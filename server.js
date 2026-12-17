import { Hono } from 'hono';
import { cors } from 'hono/cors';
import * as cheerio from 'cheerio';

import meetingsConfig from './meetings.json';
import platformPicksConfig from './platform-picks.json';

const app = new Hono();

app.use('*', cors());

const jsonResponse = (c, data, status = 200) => {
    return c.newResponse(JSON.stringify(data), status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*'
    });
};

const hkjcHeaders = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36',
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'zh-TW,zh;q=0.9,en-US;q=0.8,en;q=0.7',
    'Origin': 'https://racing.hkjc.com',
    'Referer': 'https://racing.hkjc.com/'
};

const HKJC_GRAPHQL_POST_URL = 'https://info.cld.hkjc.com/graphql/base/';
const RACING_QUERY = `query racing($date:String$venueCode:String){raceMeetings(date:$date venueCode:$venueCode){status currentNumberOfRace totalInvestment races{no status runners{id no standbyNo status name_ch name_en horse{id code}color barrierDrawNumber handicapWeight currentWeight currentRating internationalRating gearInfo racingColorFileName allowance trainerPreference last6run saddleClothNo trumpCard priority finalPosition deadHeat winOdds jockey{code name_en name_ch}trainer{code name_en name_ch}}}}}`;
const POOL_ODDS_QUERY = `query sp4e_racing_pmPool($date:String$venueCode:String$oddsTypes:[OddsType]$raceNo:Int){raceMeetings(date:$date venueCode:$venueCode){pmPools(oddsTypes:$oddsTypes raceNo:$raceNo){id status sellStatus oddsType lastUpdateTime oddsLastUpdateTime guarantee minTicketCost name_en name_ch leg{number races}cWinSelections{composite name_ch name_en starters}oddsNodes{combString oddsValue hotFavourite oddsDropValue bankerOdds{combString oddsValue}}}}}`;

const JOCKEY_RANKING_QUERY = `
query rw_GetJockeyRanking($season: String) {
  jockeyStat(season: $season) {
    code
    name_ch
    name_en
    status
    id
    isCurSsn
    season
    ssnStat {
      numFirst
      numSecond
      numThird
      numFourth
      numFifth
      numStarts
      stakeWon
      trk
      ven
    }
    dhStat {
      numFirst
      numSecond
      numThird
      numFourth
      numFifth
      numStarts
      stakeWon
      trk
      ven
    }
  }
}`;

const TRAINER_RANKING_QUERY = `
query rw_GetTrainerRanking($season: String) {
  trainerStat(season: $season) {
    code
    name_ch
    name_en
    status
    id
    isCurSsn
    season
    visitingIndex
    ssnStat {
      numFirst
      numSecond
      numThird
      numFourth
      numFifth
      numStarts
      stakeWon
      trk
      ven
    }
    dhStat {
      numFirst
      numSecond
      numThird
      numFourth
      numFifth
      numStarts
      stakeWon
      trk
      ven
    }
  }
}`;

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

const oddsCache = {};

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 8000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, { ...options, signal: controller.signal });
        if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
        }
        return await res.json();
    } finally {
        clearTimeout(timer);
    }
}

async function fetchTextWithTimeout(url, options = {}, timeoutMs = 8000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, { ...options, signal: controller.signal });
        if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
        }
        return await res.text();
    } finally {
        clearTimeout(timer);
    }
}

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

function buildRacingGraphqlUrl(dateStr, venueCode) {
    const vars = JSON.stringify({ date: dateStr, venueCode });
    return `https://info.cld.hkjc.com/graphql/base-get/?query=${encodeURIComponent(RACING_QUERY)}&operationName=racing&variables=${encodeURIComponent(vars)}`;
}

function buildPoolOddsGraphqlUrl(dateStr, venueCode, raceNo) {
    const vars = JSON.stringify({
        date: dateStr,
        venueCode,
        raceNo,
        oddsTypes: ["WIN", "PLA"]
    });
    return `https://info.cld.hkjc.com/graphql/base-get/?query=${encodeURIComponent(POOL_ODDS_QUERY)}&operationName=sp4e_racing_pmPool&variables=${encodeURIComponent(vars)}`;
}

async function postHkjcGraphQL(query, variables = null, operationName = null) {
    const payload = { query, variables };
    if (operationName) payload.operationName = operationName;

    for (let attempt = 1; attempt <= 2; attempt++) {
        try {
            const body = await fetchJsonWithTimeout(HKJC_GRAPHQL_POST_URL, {
                method: 'POST',
                headers: {
                    ...hkjcHeaders,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(payload)
            }, 8000);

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

function createEmptyStatBucket() {
    return {
        numFirst: 0,
        numSecond: 0,
        numThird: 0,
        numFourth: 0,
        numFifth: 0,
        numStarts: 0,
        stakeWon: 0
    };
}

function addStatToBucket(bucket, row) {
    if (!row) return;
    bucket.numFirst += Number(row.numFirst) || 0;
    bucket.numSecond += Number(row.numSecond) || 0;
    bucket.numThird += Number(row.numThird) || 0;
    bucket.numFourth += Number(row.numFourth) || 0;
    bucket.numFifth += Number(row.numFifth) || 0;
    bucket.numStarts += Number(row.numStarts) || 0;
    bucket.stakeWon += Number(row.stakeWon) || 0;
}

function finalizeBucket(bucket) {
    const starts = bucket.numStarts;
    const wins = bucket.numFirst;
    const top3 = bucket.numFirst + bucket.numSecond + bucket.numThird;
    return {
        ...bucket,
        winRate: starts > 0 ? Number(((wins / starts) * 100).toFixed(2)) : 0,
        placeRate: starts > 0 ? Number(((top3 / starts) * 100).toFixed(2)) : 0
    };
}

function aggregateStatByTrack(ssnStatList) {
    const raw = {
        all: createEmptyStatBucket(),
        st_turf: createEmptyStatBucket(),
        st_awt: createEmptyStatBucket(),
        hv_turf: createEmptyStatBucket()
    };

    const rows = Array.isArray(ssnStatList) ? ssnStatList : [];
    const hasExplicitAll = rows.some(
        r => String(r?.ven || '').toUpperCase() === 'ALL' && String(r?.trk || '').toUpperCase() === 'ALL'
    );

    for (const r of rows) {
        const ven = String(r?.ven || '').trim().toUpperCase();
        const trk = String(r?.trk || '').trim().toUpperCase();

        if (hasExplicitAll) {
            if (ven === 'ALL' && trk === 'ALL') {
                addStatToBucket(raw.all, r);
            }
        } else {
            addStatToBucket(raw.all, r);
        }

        if (ven === 'ST' && trk === 'TURF') {
            addStatToBucket(raw.st_turf, r);
        } else if (ven === 'ST' && trk === 'AWT') {
            addStatToBucket(raw.st_awt, r);
        } else if (ven === 'HV' && trk === 'TURF') {
            addStatToBucket(raw.hv_turf, r);
        }
    }

    return {
        all: finalizeBucket(raw.all),
        st_turf: finalizeBucket(raw.st_turf),
        st_awt: finalizeBucket(raw.st_awt),
        hv_turf: finalizeBucket(raw.hv_turf)
    };
}

function normalizeSeasonParam(rawSeason) {
    const s = String(rawSeason || '').trim();
    if (s === '25/26' || s === '2025/2026' || s === 'prev' || s === 'last') return '25/26';
    if (s === '26/27' || s === '2026/2027' || s === 'cur' || s === 'current') return '26/27';
    if (s === 'all' || s === 'both') return 'all';
    return '26/27';
}

async function fetchHkjcJockeySeason(season) {
    const cacheKey = `jockey_stat_${season}`;
    const now = Date.now();
    const ttlMs = 5 * 60 * 1000;

    if (oddsCache[cacheKey] && (now - oddsCache[cacheKey].timestamp < ttlMs)) {
        return oddsCache[cacheKey].data;
    }

    const data = await postHkjcGraphQL(JOCKEY_RANKING_QUERY, { season }, 'rw_GetJockeyRanking');
    const list = Array.isArray(data?.jockeyStat) ? data.jockeyStat : [];
    const formatted = list.map(j => ({
        id: j.id || j.code,
        code: j.code,
        name_ch: j.name_ch,
        name_en: j.name_en,
        status: j.status,
        isCurSsn: Boolean(j.isCurSsn),
        season: j.season || season,
        tracks: aggregateStatByTrack(j.ssnStat)
    }));

    oddsCache[cacheKey] = { timestamp: now, data: formatted };
    return formatted;
}

async function fetchHkjcTrainerSeason(season) {
    const cacheKey = `trainer_stat_${season}`;
    const now = Date.now();
    const ttlMs = 5 * 60 * 1000;

    if (oddsCache[cacheKey] && (now - oddsCache[cacheKey].timestamp < ttlMs)) {
        return oddsCache[cacheKey].data;
    }

    const data = await postHkjcGraphQL(TRAINER_RANKING_QUERY, { season }, 'rw_GetTrainerRanking');
    const list = Array.isArray(data?.trainerStat) ? data.trainerStat : [];
    const formatted = list.map(t => ({
        id: t.id || t.code,
        code: t.code,
        name_ch: t.name_ch,
        name_en: t.name_en,
        status: t.status,
        isCurSsn: Boolean(t.isCurSsn),
        season: t.season || season,
        visitingIndex: t.visitingIndex ?? null,
        tracks: aggregateStatByTrack(t.ssnStat)
    }));

    oddsCache[cacheKey] = { timestamp: now, data: formatted };
    return formatted;
}

app.get('/', (c) => {
    return jsonResponse(c, {
        status: 'online',
        serverTime: new Date().toISOString(),
        message: 'HKJC Official GraphQL Multi-Meeting Odds Server (Cloudflare Worker) is running.'
    });
});

app.get('/api/meetings', (c) => {
    try {
        const meetings = meetingsConfig?.meetings || [];
        return jsonResponse(c, {
            status: 'success',
            meetings
        });
    } catch (err) {
        console.error('Error reading meetings data:', err.message);
        return jsonResponse(c, {
            status: 'success',
            meetings: []
        });
    }
});

app.get('/api/odds', async (c) => {
    const dateStr = (c.req.query('date') || '2026-11-04').trim();
    const venueCode = (c.req.query('venue') || 'HV').trim().toUpperCase();
    const graphqlUrl = buildRacingGraphqlUrl(dateStr, venueCode);

    for (let attempt = 1; attempt <= 2; attempt++) {
        try {
            const rawData = await fetchJsonWithTimeout(graphqlUrl, { headers: hkjcHeaders }, 8000);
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
                    runners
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

    const graphqlUrl = buildPoolOddsGraphqlUrl(dateStr, venueCode, raceNo);

    for (let attempt = 1; attempt <= 2; attempt++) {
        try {
            const payload = await fetchJsonWithTimeout(graphqlUrl, { headers: hkjcHeaders }, 8000);
            if (payload && !payload.errors) {
                oddsCache[cacheKey] = { timestamp: now, data: payload };
                return jsonResponse(c, payload);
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

        const graphqlUrl = buildPoolOddsGraphqlUrl(dateStr, venueCode, raceNo);

        for (let attempt = 1; attempt <= 2; attempt++) {
            try {
                const payload = await fetchJsonWithTimeout(graphqlUrl, { headers: hkjcHeaders }, 8000);
                if (payload && !payload.errors) {
                    oddsCache[cacheKey] = { timestamp: now, data: payload };
                    return { raceNo, status: 'success', data: payload };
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

app.get('/api/scrape-race', async (c) => {
    const dateStr = c.req.query('date');
    const venue = (c.req.query('venue') || '').toUpperCase();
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
        const html = await fetchTextWithTimeout(targetUrl, {
            headers: {
                ...hkjcHeaders,
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8'
            }
        }, 8000);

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
            venue,
            raceNo,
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
            targetUrl,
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
        oddsCache[cacheKey] = { timestamp: now, data: payload };
    }

    return jsonResponse(c, payload);
});

app.get('/api/meeting-results', async (c) => {
    const dateStr = (c.req.query('date') || '').trim();
    const venueCode = (c.req.query('venue') || '').trim().toUpperCase();

    if (!dateStr || !venueCode) {
        return jsonResponse(c, { status: 'error', message: '請提供 date 與 venue 參數 (例如: ?date=2026-11-08&venue=ST)' }, 400);
    }

    const graphqlUrl = buildRacingGraphqlUrl(dateStr, venueCode);

    try {
        const rawData = await fetchJsonWithTimeout(graphqlUrl, { headers: hkjcHeaders }, 8000);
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
                topRunners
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

app.get('/api/platform-picks', (c) => {
    const dateStr = (c.req.query('date') || '').trim();
    const venueCode = (c.req.query('venue') || '').trim().toUpperCase();

    try {
        const rawData = platformPicksConfig || {};
        const meetingsMap = rawData.meetings || {};
        const meetingKey = (dateStr && venueCode) ? `${dateStr}_${venueCode}` : null;

        return jsonResponse(c, {
            status: 'success',
            updatedAt: rawData.updatedAt || null,
            title: rawData.title || '平台心水',
            meetingKey,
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

app.get('/api/jockey-stats', async (c) => {
    const seasonParam = normalizeSeasonParam(c.req.query('season'));

    try {
        if (seasonParam === 'all') {
            const [prevSeason, curSeason] = await Promise.all([
                fetchHkjcJockeySeason('25/26'),
                fetchHkjcJockeySeason('26/27')
            ]);
            return jsonResponse(c, {
                status: 'success',
                updatedAt: new Date().toISOString(),
                seasons: {
                    '25/26': { label: '上季 (25/26)', jockeys: prevSeason },
                    '26/27': { label: '今季 (26/27)', jockeys: curSeason }
                }
            });
        }

        const jockeys = await fetchHkjcJockeySeason(seasonParam);
        const label = seasonParam === '25/26' ? '上季 (25/26)' : '今季 (26/27)';

        return jsonResponse(c, {
            status: 'success',
            updatedAt: new Date().toISOString(),
            season: seasonParam,
            label,
            jockeys
        });
    } catch (err) {
        console.warn(`[Jockey-Stats Error (${seasonParam})]: ${err.message}`);
        return jsonResponse(c, {
            status: 'error',
            message: '無法取得馬會騎師統計資料',
            errorDetails: err.message
        }, 502);
    }
});

app.get('/api/trainer-stats', async (c) => {
    const seasonParam = normalizeSeasonParam(c.req.query('season'));

    try {
        if (seasonParam === 'all') {
            const [prevSeason, curSeason] = await Promise.all([
                fetchHkjcTrainerSeason('25/26'),
                fetchHkjcTrainerSeason('26/27')
            ]);
            return jsonResponse(c, {
                status: 'success',
                updatedAt: new Date().toISOString(),
                seasons: {
                    '25/26': { label: '上季 (25/26)', trainers: prevSeason },
                    '26/27': { label: '今季 (26/27)', trainers: curSeason }
                }
            });
        }

        const trainers = await fetchHkjcTrainerSeason(seasonParam);
        const label = seasonParam === '25/26' ? '上季 (25/26)' : '今季 (26/27)';

        return jsonResponse(c, {
            status: 'success',
            updatedAt: new Date().toISOString(),
            season: seasonParam,
            label,
            trainers
        });
    } catch (err) {
        console.warn(`[Trainer-Stats Error (${seasonParam})]: ${err.message}`);
        return jsonResponse(c, {
            status: 'error',
            message: '無法取得馬會練馬師統計資料',
            errorDetails: err.message
        }, 502);
    }
});

export default app;
