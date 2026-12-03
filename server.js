import { Hono } from 'hono';
import { cors } from 'hono/cors';
import axios from 'axios';
import * as cheerio from 'cheerio';

// 引入根目錄的 meetings.json (Cloudflare Worker 支援 JSON module 導入)
import meetingsConfig from './meetings.json';
import platformPicksConfig from './platform-picks.json';

const app = new Hono();

// 啟用 CORS
app.use('*', cors());

// 💡 顯式指定 UTF-8 編碼，徹底解決手機 Safari 直接打開網址時的中文亂碼問題
const jsonResponse = (c, data, status = 200) => {
    return c.newResponse(JSON.stringify(data), status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*'
    });
};

// 模擬馬會瀏覽器請求標頭
const hkjcHeaders = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36',
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'zh-TW,zh;q=0.9,en-US;q=0.8,en;q=0.7',
    'Origin': 'https://racing.hkjc.com',
    'Referer': 'https://racing.hkjc.com/'
};

const HKJC_GRAPHQL_POST_URL = 'https://info.cld.hkjc.com/graphql/base/';

const WT_WEATHER_MEETING_QUERY = `query wt_WeatherMeeting( $localSim: LocalSim, $status: [MeetingStatus!])  {
  commonMeetings(localSim: $localSim, status: $status) {
    date
    venueCode
    meetingTrack_en
    meetingTrack_ch
    status
    totalNumberOfRace
    currentNumberOfRace
     meetingType
     penetrometerReadings {
      reading
      readingTime
      sequenceNumber
    }
    hammerReadings {
      sequenceNumber
      readingTime
      reading
    }
    course {
      code
      chinese
      english
      mandarin
    }
    races {
      go_en
      go_ch
      status
      no
      raceTrack {
        code
      }
    }
  }
}`;

const WT_WEATHER_MEETING_VARIABLES = {
    localSim: "LOCAL",
    status: [
        "DECLARED",
        "DEFINED",
        "STARTED",
        "CLOSED",
        "ABANDON_PARTIAL",
        "ABANDON"
    ]
};

const WEATHER_STATION_QUERY = `query Weather {
  weather {
    racecourse
    sectional {
      location
      date
      time
      avgCorrectedWindDirection
      avgCorrectedWindSpeed
      correctedGustDirection
      correctedGustSpeed
      gpsPosition
      supplyVoltage
      status
      isValid
    }
    weatherStation {
      location
      date
      time
      avgCorrectedWindDirection
      avgCorrectedWindSpeed
      correctedGustDirection
      correctedGustSpeed
      gpsPosition
      supplyVoltage
      relativeHumidity
      temperature
      solarRadiation
      sunshineHour
      pressure
      correctedGustSpeedDailyMax
      relativeHumidityDailyMax
      relativeHumidityDailyMin
      temperatureDailyMax
      temperatureDailyMin
      rainFallPrecipitation1Min
      rainFallPrecipitation10Min
      rainPrecipitationDailyTotal
      soilVolumeticWaterContent
      soilMoistureLoss1Min
      soilMoistureLossDailyTotal
      soilMoistureLoss24H
      status
      isValid
    }
  }
}`;

// 記憶體快取
const oddsCache = {};

// 從 runner.id（例如 "20261206ST01J532"）解析實際賽事日期、場地、場次及馬匹代碼
function parseRunnerMeetingId(runnerId) {
    const raw = String(runnerId || '').trim();
    const m = raw.match(/^(\d{4})(\d{2})(\d{2})([A-Z]{2})(\d{2})([A-Z0-9]+)$/i);
    if (!m) return null;
    return {
        date: `${m[1]}-${m[2]}-${m[3]}`,
        venue: m[4].toUpperCase(),
        raceNo: parseInt(m[5], 10),
        horseCode: m[6].toUpperCase()
    };
}

// 從 raceMeetings / races 推導出真實賽事日期與場地
function extractActualMeetingFromRaces(racesList, requestedDate, requestedVenue) {
    if (!Array.isArray(racesList)) return { date: null, venue: null };

    for (const race of racesList) {
        for (const r of (race?.runners || [])) {
            const parsed = parseRunnerMeetingId(r?.id);
            if (parsed && parsed.date && parsed.venue) {
                return { date: parsed.date, venue: parsed.venue };
            }
        }
    }

    return {
        date: requestedDate || null,
        venue: requestedVenue ? requestedVenue.toUpperCase() : null
    };
}

async function postHkjcGraphQL(query, variables = null, operationName = null) {
    const payload = { query, variables };
    if (operationName) payload.operationName = operationName;

    for (let attempt = 1; attempt <= 2; attempt++) {
        try {
            const response = await axios.post(HKJC_GRAPHQL_POST_URL, payload, {
                headers: {
                    ...hkjcHeaders,
                    'Content-Type': 'application/json'
                },
                timeout: 8000
            });
            const body = response.data;
            if (body?.errors && body.errors.length > 0) {
                throw new Error(body.errors.map(e => e.message).join('; '));
            }
            return body?.data || {};
        } catch (err) {
            if (attempt === 2) throw err;
            await new Promise(r => setTimeout(r, 400));
        }
    }
    return {};
}

function getLatestReading(readings) {
    if (!Array.isArray(readings) || readings.length === 0) return null;
    return [...readings].sort((a, b) => (b.sequenceNumber || 0) - (a.sequenceNumber || 0))[0];
}

// 0. 伺服器健康檢查
app.get('/', (c) => {
    return jsonResponse(c, {
        status: 'online',
        serverTime: new Date().toISOString(),
        message: 'HKJC Official GraphQL Multi-Meeting Odds Server (Cloudflare Worker) is running.'
    });
});

// 1. 賽事選單 API (動態讀取 meetings.json)
app.get('/api/meetings', (c) => {
    try {
        const meetings = meetingsConfig.meetings || [];
        return jsonResponse(c, {
            status: 'success',
            meetings: meetings
        });
    } catch (err) {
        console.error('Error reading meetings data:', err.message);
        return jsonResponse(c, {
            status: 'success',
            meetings: []
        });
    }
});

// 2. 核心排位數據 API (透過 runner.id 校對實際賽日與場地，避免跨日錯配)
app.get('/api/odds', async (c) => {
    const dateStr = (c.req.query('date') || '2026-11-04').trim();
    const venueCode = (c.req.query('venue') || 'HV').trim().toUpperCase();

    const graphqlQuery = `query racing($date:String$venueCode:String){raceMeetings(date:$date venueCode:$venueCode){status currentNumberOfRace totalInvestment races{no status runners{id no standbyNo status name_ch name_en horse{id code}color barrierDrawNumber handicapWeight currentWeight currentRating internationalRating gearInfo racingColorFileName allowance trainerPreference last6run saddleClothNo trumpCard priority finalPosition deadHeat winOdds jockey{code name_en name_ch}trainer{code name_en name_ch}}}}}`;
    const graphqlVariables = JSON.stringify({ date: dateStr, venueCode: venueCode });
    const graphqlUrl = `https://info.cld.hkjc.com/graphql/base-get/?query=${encodeURIComponent(graphqlQuery)}&operationName=racing&variables=${encodeURIComponent(graphqlVariables)}`;

    for (let attempt = 1; attempt <= 2; attempt++) {
        try {
            const response = await axios.get(graphqlUrl, { headers: hkjcHeaders, timeout: 8000 });
            const rawData = response.data;
            const raceMeetings = rawData?.data?.raceMeetings || rawData?.raceMeetings || [];

            if (!raceMeetings || raceMeetings.length === 0) {
                return jsonResponse(c, {
                    status: "no_data",
                    message: `馬會於 ${dateStr} (${venueCode}) 未有賽事資料或排位表。`,
                    meetingDate: dateStr,
                    venue: venueCode,
                    races: []
                }, 404);
            }

            const meeting = raceMeetings[0];
            const racesList = meeting.races || [];
            const actualMeta = extractActualMeetingFromRaces(racesList, dateStr, venueCode);

            if (
                (actualMeta.date && actualMeta.date !== dateStr) ||
                (actualMeta.venue && actualMeta.venue !== venueCode)
            ) {
                return jsonResponse(c, {
                    status: "no_data",
                    message: `請求賽日 (${dateStr} ${venueCode}) 與馬會實際返回賽事 (${actualMeta.date || '未知'} ${actualMeta.venue || '未知'}) 不符。`,
                    requestedDate: dateStr,
                    requestedVenue: venueCode,
                    actualMeetingDate: actualMeta.date,
                    actualVenue: actualMeta.venue,
                    meetingDate: dateStr,
                    venue: venueCode,
                    totalRaces: 0,
                    races: []
                }, 404);
            }

            const effectiveDate = actualMeta.date || dateStr;
            const effectiveVenue = actualMeta.venue || venueCode;

            const formattedRaces = racesList.map(race => {
                const runners = (race.runners || []).map(r => {
                    const parsedId = parseRunnerMeetingId(r.id);
                    return {
                        runnerId: r.id || "",
                        horseCode: parsedId?.horseCode || r.horse?.code || "",
                        horseNo: r.no ?? r.saddleClothNo ?? "-",
                        horseName: r.name_ch || r.name_en || "-",
                        horseNameEn: r.name_en || "",
                        draw: r.barrierDrawNumber ?? "-",
                        weight: r.handicapWeight ?? "-",
                        rating: r.currentRating ?? "-",
                        last6run: r.last6run ?? "-",
                        gearInfo: r.gearInfo ?? "",
                        jockey: r.jockey?.name_ch || r.jockey?.name_en || "-",
                        trainer: r.trainer?.name_ch || r.trainer?.name_en || "-",
                        status: r.status || "NORMAL",
                        finalPosition: r.finalPosition ?? "-",
                        deadHeat: r.deadHeat ?? false,
                        winOdds: "-",
                        plaOdds: "-"
                    };
                });

                return {
                    meetingDate: effectiveDate,
                    venue: effectiveVenue,
                    raceNo: race.no,
                    status: race.status || "SCHEDULED",
                    totalRunners: runners.length,
                    runners: runners
                };
            });

            return jsonResponse(c, {
                status: "success",
                message: `成功取得馬會官方排位及名次數據 (${effectiveDate} ${effectiveVenue})`,
                meetingDate: effectiveDate,
                venue: effectiveVenue,
                totalRaces: formattedRaces.length,
                races: formattedRaces
            });

        } catch (err) {
            console.warn(`[Odds Attempt ${attempt} Failed]: ${err.message}`);
            if (attempt === 2) {
                return jsonResponse(c, {
                    status: "error",
                    message: "無法取得馬會伺服器數據。",
                    errorDetails: err.message
                }, 502);
            }
            await new Promise(r => setTimeout(r, 500));
        }
    }
});

// 3. 專用實時賠率 API (使用已驗證 100% 成功的 Query)
app.get('/api/pool-odds', async (c) => {
    const dateStr = c.req.query('date');
    const venueCode = c.req.query('venue');
    const raceNo = parseInt(c.req.query('raceNo') || c.req.query('raceno') || '1', 10);

    if (!dateStr || !venueCode) {
        return jsonResponse(c, { status: 'error', message: 'Missing date or venue.' }, 400);
    }

    const cacheKey = `${dateStr}_${venueCode}_${raceNo}`;
    const now = Date.now();

    const isLocalMeeting = (venueCode === 'ST' || venueCode === 'HV');
    const currentTTL = isLocalMeeting ? 6000 : 12000;

    if (oddsCache[cacheKey] && (now - oddsCache[cacheKey].timestamp < currentTTL)) {
        return jsonResponse(c, oddsCache[cacheKey].data);
    }

    const graphqlQuery = `query sp4e_racing_pmPool($date:String$venueCode:String$oddsTypes:[OddsType]$raceNo:Int){raceMeetings(date:$date venueCode:$venueCode){pmPools(oddsTypes:$oddsTypes raceNo:$raceNo){id status sellStatus oddsType lastUpdateTime oddsLastUpdateTime guarantee minTicketCost name_en name_ch leg{number races}cWinSelections{composite name_ch name_en starters}oddsNodes{combString oddsValue hotFavourite oddsDropValue bankerOdds{combString oddsValue}}}}}`;

    const graphqlVariables = JSON.stringify({
        date: dateStr,
        venueCode: venueCode,
        raceNo: raceNo,
        oddsTypes: ["WIN", "PLA"]
    });

    const graphqlUrl = `https://info.cld.hkjc.com/graphql/base-get/?query=${encodeURIComponent(graphqlQuery)}&operationName=sp4e_racing_pmPool&variables=${encodeURIComponent(graphqlVariables)}`;

    for (let attempt = 1; attempt <= 2; attempt++) {
        try {
            const response = await axios.get(graphqlUrl, { headers: hkjcHeaders, timeout: 8000 });

            if (response.data && !response.data.errors) {
                oddsCache[cacheKey] = {
                    timestamp: now,
                    data: response.data
                };
                return jsonResponse(c, response.data);
            }
        } catch (err) {
            console.warn(`[Pool-Odds Attempt ${attempt} Failed for ${venueCode} R${raceNo}]: ${err.message}`);

            if (oddsCache[cacheKey]) {
                return jsonResponse(c, oddsCache[cacheKey].data);
            }

            if (attempt === 1) {
                await new Promise(r => setTimeout(r, 600));
            } else {
                return jsonResponse(c, {
                    status: 'error',
                    message: '馬會伺服器暫時繁忙 (503 Service Unavailable)',
                    errorDetails: err.message
                }, 503);
            }
        }
    }
});

// 4. 多場次實時賠率 API (同步使用正確的 Query)
app.get('/api/mutliPool-odds', async (c) => {
    const dateStr = c.req.query('date');
    const venueCode = c.req.query('venue');
    const raceNoParam = c.req.query('raceNo') || c.req.query('raceno') || '1';

    if (!dateStr || !venueCode) {
        return jsonResponse(c, { status: 'error', message: 'Missing date or venue.' }, 400);
    }

    let raceNos = [];
    if (raceNoParam.includes('-')) {
        const [start, end] = raceNoParam.split('-').map(n => parseInt(n, 10));
        for (let i = start; i <= end; i++) raceNos.push(i);
    } else if (raceNoParam.includes(',')) {
        raceNos = raceNoParam.split(',').map(n => parseInt(n.trim(), 10)).filter(n => !isNaN(n));
    } else {
        const single = parseInt(raceNoParam, 10);
        raceNos = isNaN(single) ? [1] : [single];
    }

    const now = Date.now();
    const isLocalMeeting = (venueCode === 'ST' || venueCode === 'HV');
    const currentTTL = isLocalMeeting ? 6000 : 12000;

    const results = await Promise.all(raceNos.map(async (raceNo) => {
        const cacheKey = `${dateStr}_${venueCode}_${raceNo}`;

        if (oddsCache[cacheKey] && (now - oddsCache[cacheKey].timestamp < currentTTL)) {
            return { raceNo, status: 'success', data: oddsCache[cacheKey].data };
        }

        const graphqlQuery = `query sp4e_racing_pmPool($date:String$venueCode:String$oddsTypes:[OddsType]$raceNo:Int){raceMeetings(date:$date venueCode:$venueCode){pmPools(oddsTypes:$oddsTypes raceNo:$raceNo){id status sellStatus oddsType lastUpdateTime oddsLastUpdateTime guarantee minTicketCost name_en name_ch leg{number races}cWinSelections{composite name_ch name_en starters}oddsNodes{combString oddsValue hotFavourite oddsDropValue bankerOdds{combString oddsValue}}}}}`;

        const graphqlVariables = JSON.stringify({
            date: dateStr,
            venueCode: venueCode,
            raceNo: raceNo,
            oddsTypes: ["WIN", "PLA"]
        });

        const graphqlUrl = `https://info.cld.hkjc.com/graphql/base-get/?query=${encodeURIComponent(graphqlQuery)}&operationName=sp4e_racing_pmPool&variables=${encodeURIComponent(graphqlVariables)}`;

        for (let attempt = 1; attempt <= 2; attempt++) {
            try {
                const response = await axios.get(graphqlUrl, { headers: hkjcHeaders, timeout: 8000 });
                if (response.data && !response.data.errors) {
                    oddsCache[cacheKey] = {
                        timestamp: now,
                        data: response.data
                    };
                    return { raceNo, status: 'success', data: response.data };
                }
            } catch (err) {
                if (attempt === 2) {
                    if (oddsCache[cacheKey]) {
                        return { raceNo, status: 'success_fallback', data: oddsCache[cacheKey].data };
                    }
                    return { raceNo, status: 'error', message: err.message };
                }
                await new Promise(r => setTimeout(r, 400));
            }
        }
        return { raceNo, status: 'error', message: 'Failed to fetch odds' };
    }));

    return jsonResponse(c, {
        status: 'success',
        date: dateStr,
        venue: venueCode,
        racesOdds: results
    });
});

// 5. 爬取官方網頁本地賽事資訊 API (專注處理 ST / HV)
app.get('/api/scrape-race', async (c) => {
    const dateStr = c.req.query('date'); // 格式: YYYY-MM-DD
    const venue = (c.req.query('venue')).toUpperCase();
    const raceNo = c.req.query('raceNo');

    if (venue !== 'ST' && venue !== 'HV') {
        return jsonResponse(c, {
            status: 'error',
            message: '此 Endpoint 現僅支援本地賽事 (ST 或 HV)。'
        }, 400);
    }

    const dateSlash = dateStr.replace(/-/g, '/');
    const targetUrl = `https://racing.hkjc.com/zh-hk/local/information/racecard?racedate=${dateSlash}&Racecourse=${venue}&RaceNo=${raceNo}`;

    try {
        const response = await axios.get(targetUrl, { 
            headers: {
                ...hkjcHeaders,
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8'
            }, 
            timeout: 8000 
        });

        const html = response.data;
        const $ = cheerio.load(html);

        const containerText = $('div.f_fs13').text();
        const raceName = $('div.f_fs13 span.font_wb').text().trim();
        const timeMatch = containerText.match(/(\d{2}:\d{2})/);
        const distanceMatch = containerText.match(/(\d+)\s*米/);

        const classMatch = containerText.match(/(第[一二三四五]班|新馬賽|[\u4e00-\u9fa5]+級賽|[\u4e00-\u9fa5]+大賽)/);
        const surfaceMatch = containerText.match(/(\d{2}:\d{2})(草地|全天候跑道)/);
        const surface = surfaceMatch ? surfaceMatch[2] : '';

        const trackMatch = containerText.match(/["“]([^"”]+)["”]\s*賽道/);
        let trackDesc = trackMatch ? `${trackMatch[1]}賽道` : '-';
        
        if (surface) {
            trackDesc = trackMatch ? `${surface} (${trackMatch[1]}賽道)` : surface;
        }

        const ratingMatch = containerText.match(/評分[:\s]*([0-9\-\s]+)/);
        const prizeMatch = containerText.match(/獎金[:\s]*(\$[0-9,]+)/);
        const cleanPrize = prizeMatch ? prizeMatch[1].replace(/,$/, '') : '-';

        const raceInfo = {
            type: 'local',
            venue: venue,
            raceNo: raceNo,
            raceName: raceName || '-',
            postTime: timeMatch ? timeMatch[1] : '-',
            distance: distanceMatch ? distanceMatch[1] + '米' : '-',
            raceClass: classMatch ? classMatch[0] : '-',
            track: trackDesc,
            rating: ratingMatch ? `評分: ${ratingMatch[1].trim()}` : '-',
            prize: cleanPrize !== '-' ? `獎金: ${cleanPrize}` : '-',
            rawText: containerText.trim()
        };

        return jsonResponse(c, {
            status: 'success',
            targetUrl: targetUrl,
            data: raceInfo
        });

    } catch (err) {
        console.warn(`[Scrape Error]: ${err.message}`);
        return jsonResponse(c, { 
            status: 'error', 
            message: `無法抓取網頁資料: ${err.message}`,
            url: targetUrl 
        }, 502);
    }
});

// 6. 整合賽日場地讀數 (wt_WeatherMeeting) + 即時氣象/風速 (Weather)
app.get('/api/weather-meeting', async (c) => {
    const requestedVenue = (c.req.query('venue') || '').trim().toUpperCase();
    const requestedDate = (c.req.query('date') || '').trim();

    const cacheKey = `weather_meeting_${requestedVenue || 'ALL'}_${requestedDate || 'LATEST'}`;
    const now = Date.now();
    const ttl = 15000;

    if (oddsCache[cacheKey] && (now - oddsCache[cacheKey].timestamp < ttl)) {
        return jsonResponse(c, oddsCache[cacheKey].data);
    }

    const errors = [];
    const [meetingRes, weatherRes] = await Promise.allSettled([
        postHkjcGraphQL(WT_WEATHER_MEETING_QUERY, WT_WEATHER_MEETING_VARIABLES, 'wt_WeatherMeeting'),
        postHkjcGraphQL(WEATHER_STATION_QUERY, null, 'Weather')
    ]);

    const meetingData = meetingRes.status === 'fulfilled' ? meetingRes.value : null;
    if (meetingRes.status === 'rejected') {
        console.warn(`[wt_WeatherMeeting Failed]: ${meetingRes.reason?.message}`);
        errors.push({ source: 'wt_WeatherMeeting', message: meetingRes.reason?.message || 'Fetch failed' });
    }

    const weatherData = weatherRes.status === 'fulfilled' ? weatherRes.value : null;
    if (weatherRes.status === 'rejected') {
        console.warn(`[Weather Failed]: ${weatherRes.reason?.message}`);
        errors.push({ source: 'Weather', message: weatherRes.reason?.message || 'Fetch failed' });
    }

    if (!meetingData && !weatherData && oddsCache[cacheKey]) {
        return jsonResponse(c, oddsCache[cacheKey].data);
    }

    const meetings = Array.isArray(meetingData?.commonMeetings) ? meetingData.commonMeetings : [];
    const allWeather = Array.isArray(weatherData?.weather) ? weatherData.weather : [];

    let matchedMeeting = null;
    if (requestedDate && requestedVenue) {
        matchedMeeting = meetings.find(m => m.date === requestedDate && m.venueCode === requestedVenue) || null;
    }
    if (!matchedMeeting && requestedVenue) {
        matchedMeeting = meetings.find(m => m.venueCode === requestedVenue) || null;
    }
    if (!matchedMeeting && requestedDate) {
        matchedMeeting = meetings.find(m => m.date === requestedDate) || null;
    }
    if (!matchedMeeting && meetings.length > 0) {
        matchedMeeting = meetings[0];
    }

    const effectiveVenue = requestedVenue || matchedMeeting?.venueCode || 'ST';
    const matchedWeather = allWeather.find(w => w.racecourse === effectiveVenue) || null;

    const latestPenetrometer = getLatestReading(matchedMeeting?.penetrometerReadings);
    const latestHammer = getLatestReading(matchedMeeting?.hammerReadings);

    const races = Array.isArray(matchedMeeting?.races)
        ? matchedMeeting.races.map(r => ({
            raceNo: r.no,
            status: r.status,
            goingCh: r.go_ch,
            goingEn: r.go_en,
            trackCode: r.raceTrack?.code || null
        }))
        : [];

    const validSectionals = Array.isArray(matchedWeather?.sectional)
        ? matchedWeather.sectional.filter(s => s && s.isValid !== false)
        : [];

    const payload = {
        status: 'success',
        updatedAt: new Date().toISOString(),
        venue: effectiveVenue,
        date: matchedMeeting?.date || requestedDate || null,
        meeting: matchedMeeting
            ? {
                date: matchedMeeting.date,
                venueCode: matchedMeeting.venueCode,
                meetingType: matchedMeeting.meetingType,
                status: matchedMeeting.status,
                trackCh: matchedMeeting.meetingTrack_ch,
                trackEn: matchedMeeting.meetingTrack_en,
                totalRaces: matchedMeeting.totalNumberOfRace,
                currentRace: matchedMeeting.currentNumberOfRace,
                course: matchedMeeting.course
                    ? {
                        code: matchedMeeting.course.code,
                        chinese: matchedMeeting.course.chinese,
                        english: matchedMeeting.course.english
                    }
                    : null,
                penetrometer: {
                    latest: latestPenetrometer,
                    history: matchedMeeting.penetrometerReadings || []
                },
                hammer: {
                    latest: latestHammer,
                    history: matchedMeeting.hammerReadings || []
                },
                races
            }
            : null,
        weather: matchedWeather
            ? {
                racecourse: matchedWeather.racecourse,
                station: matchedWeather.weatherStation || null,
                sectional: validSectionals
            }
            : null,
        allMeetings: meetings.map(m => ({
            date: m.date,
            venueCode: m.venueCode,
            status: m.status,
            trackCh: m.meetingTrack_ch
        })),
        availableVenues: allWeather.map(w => w.racecourse)
    };

    if (errors.length > 0) {
        payload.errors = errors;
    }

    if (meetingData || weatherData) {
        oddsCache[cacheKey] = {
            timestamp: now,
            data: payload
        };
    }

    return jsonResponse(c, payload);
});

// 💡 參考 /api/odds 的成功架構，只輸出全日各場次的頭4名賽果（同步透過 runner.id 校對賽日與場地）
app.get('/api/meeting-results', async (c) => {
    const dateStr = (c.req.query('date') || '').trim();
    const venueCode = (c.req.query('venue') || '').trim().toUpperCase();
    
    if (!dateStr || !venueCode) {
        return jsonResponse(c, { status: 'error', message: '請提供 date 與 venue 參數 (例如: ?date=2026-11-08&venue=ST)' }, 400);
    }

    const graphqlQuery = `query racing($date:String$venueCode:String){raceMeetings(date:$date venueCode:$venueCode){status currentNumberOfRace totalInvestment races{no status runners{id no standbyNo status name_ch name_en horse{id code}color barrierDrawNumber handicapWeight currentWeight currentRating internationalRating gearInfo racingColorFileName allowance trainerPreference last6run saddleClothNo trumpCard priority finalPosition deadHeat winOdds jockey{code name_en name_ch}trainer{code name_en name_ch}}}}}`;
    const graphqlVariables = JSON.stringify({ date: dateStr, venueCode: venueCode });
    const graphqlUrl = `https://info.cld.hkjc.com/graphql/base-get/?query=${encodeURIComponent(graphqlQuery)}&operationName=racing&variables=${encodeURIComponent(graphqlVariables)}`;

    try {
        const response = await axios.get(graphqlUrl, { headers: hkjcHeaders, timeout: 8000 });
        const rawData = response.data;
        const raceMeetings = rawData?.data?.raceMeetings || rawData?.raceMeetings || [];

        if (!raceMeetings || raceMeetings.length === 0) {
            return jsonResponse(c, {
                status: "no_data",
                message: `馬會於 ${dateStr} (${venueCode}) 未有賽事資料。`,
                races: []
            }, 404);
        }

        const meeting = raceMeetings[0];
        const racesList = meeting.races || [];
        const actualMeta = extractActualMeetingFromRaces(racesList, dateStr, venueCode);

        if (
            (actualMeta.date && actualMeta.date !== dateStr) ||
            (actualMeta.venue && actualMeta.venue !== venueCode)
        ) {
            return jsonResponse(c, {
                status: "no_data",
                message: `請求賽日 (${dateStr} ${venueCode}) 與馬會實際返回賽事 (${actualMeta.date || '未知'} ${actualMeta.venue || '未知'}) 不符。`,
                requestedDate: dateStr,
                requestedVenue: venueCode,
                actualMeetingDate: actualMeta.date,
                actualVenue: actualMeta.venue,
                meetingDate: dateStr,
                venue: venueCode,
                totalRaces: 0,
                races: []
            }, 404);
        }

        const effectiveDate = actualMeta.date || dateStr;
        const effectiveVenue = actualMeta.venue || venueCode;

        const formattedRaces = racesList.map(race => {
            const topRunners = (race.runners || [])
                .map(r => ({
                    horseNo: r.no ?? r.saddleClothNo ?? "-",
                    horseName: r.name_ch || r.name_en || "-",
                    finalPosition: parseInt(r.finalPosition, 10),
                    deadHeat: r.deadHeat ?? false
                }))
                .filter(r => !isNaN(r.finalPosition) && r.finalPosition >= 1 && r.finalPosition <= 4)
                .sort((a, b) => a.finalPosition - b.finalPosition);

            return {
                raceNo: race.no,
                status: race.status || "SCHEDULED",
                topRunners: topRunners
            };
        });

        return jsonResponse(c, {
            status: 'success',
            meetingDate: effectiveDate,
            venue: effectiveVenue,
            totalRaces: formattedRaces.length,
            races: formattedRaces
        });

    } catch (err) {
        console.error('獲取全日賽果失敗:', err.message);
        return jsonResponse(c, { status: 'error', message: '無法連接馬會伺服器或解析失敗', errorDetails: err.message }, 500);
    }
});

// 7. 平台心水 API (支援多賽日並核對 meetingDate 與 venue)
app.get('/api/platform-picks', (c) => {
    const dateStr = (c.req.query('date') || '').trim();
    const venueCode = (c.req.query('venue') || '').trim().toUpperCase();

    try {
        const rawData = platformPicksConfig || {};
        const meetingsMap = rawData.meetings || {};
        const meetingKey = (dateStr && venueCode) ? `${dateStr}_${venueCode}` : null;

        let matchedMeetingPicks = null;
        if (meetingKey) {
            const candidate = meetingsMap[meetingKey];
            const cDate = String(candidate?.meetingDate || candidate?.date || '').trim();
            const cVenue = String(candidate?.venue || candidate?.venueCode || '').trim().toUpperCase();
            const isMatched = Boolean(candidate)
                && (!cDate || cDate === dateStr)
                && (!cVenue || cVenue === venueCode);

            matchedMeetingPicks = isMatched
                ? {
                    meetingDate: cDate || dateStr,
                    venue: cVenue || venueCode,
                    races: (candidate.races && typeof candidate.races === 'object') ? candidate.races : {}
                }
                : {
                    meetingDate: dateStr,
                    venue: venueCode,
                    races: {}
                };
        }

        return jsonResponse(c, {
            status: 'success',
            updatedAt: rawData.updatedAt || null,
            title: rawData.title || '平台心水',
            meetingKey: meetingKey,
            meetingDate: dateStr || null,
            venue: venueCode || null,
            meetings: meetingsMap
        });
    } catch (err) {
        console.error('Error reading platform picks:', err.message);
        return jsonResponse(c, {
            status: 'error',
            message: '無法讀取平台心水設定',
            errorDetails: err.message
        }, 500);
    }
});

export default app;
