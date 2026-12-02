/* eslint-disable no-await-in-loop */
const { readFile, writeFile } = require('node:fs/promises');
const { sequelize } = require('../config/database');
const { createCandidateSet, signature } = require('../domain/routes/candidateGeometry');
const { alternativesWeightFactor } = require('../domain/routes/routePreferences');
const {
  exposurePenalty,
  hasRequiredExposure,
  selectWeightedRoute
} = require('../domain/routes/weightedRouteSelection');
const { calculateWeightedRouteComparison } = require('../services/routing/weightedRouteService');
const { searchRouteCandidates } = require('../services/routing/searchRouteCandidates');
const { searchRouteCandidates: searchV4 } = require('../services/routing/legacyCandidateSearch');
const { findRouteWaypoints } = require('../services/routing/routeWaypoints');
const { deadlineError } = require('../utils/deadline');

const routeKey = ({ geometry, duration }) => `${duration}:${signature(geometry)}`;
const profileKey = ({ shareFactor, weightFactor, targetCount = 3 }) =>
  [shareFactor, weightFactor, targetCount].join('/');
const viaKey = ({ lat, lng }) => `${lat}/${lng}`;
const EXTENDED = process.argv.includes('--extended');
const VERSION = EXTENDED ? 'V6' : 'V5';
const OPTIONS = (EXTENDED ? [8, 10, 12, 14, 16] : [1, 3, 6, 8, 10]).flatMap((maxCalls) =>
  (EXTENDED ? [10, 15, 20, 30] : [5, 10, 15, 20]).flatMap((target) =>
    (EXTENDED ? [5000, 8000, 10000] : [3000, 5000, 8000, 10000]).map((latencyMs) => ({
      maxCalls,
      target,
      latencyMs
    }))
  )
);
const BASELINE = { maxCalls: 6, target: 10, latencyMs: 6500, waypointLimit: 2 };
const PREFERRED = EXTENDED
  ? { maxCalls: 16, target: 20, latencyMs: 10000 }
  : { maxCalls: 8, target: 10, latencyMs: 8000 };
const WAYPOINT_LIMIT = EXTENDED ? 12 : 6;
const identifier = (policy) => [policy.maxCalls, policy.target, policy.latencyMs].join('/');

function timeline() {
  let now = 0;
  let timer;
  const jobs = [];
  function dispatch() {
    timer = null;
    jobs.sort((a, b) => a.at - b.at);
    const job = jobs.shift();
    now = job.at;
    job.complete();
    if (jobs.length) timer = setImmediate(dispatch);
  }
  return {
    now: () => now,
    wait: (ms) =>
      new Promise((complete) => {
        jobs.push({ at: now + Math.max(0, ms), complete });
        if (!timer) timer = setImmediate(dispatch);
      })
  };
}

async function measure(trip) {
  const values = [...Object.values(trip.profiles), ...trip.waypoints].flatMap(
    ({ routes }) => routes
  );
  const known = new Map();
  const unique = [...new Map(values.map((route) => [routeKey(route), route])).values()];
  let waypointMs = null;
  let measuredMs = 0;
  await calculateWeightedRouteComparison(trip.input, {
    candidateSearch: async ({
      evaluator,
      evaluate,
      weights,
      wind,
      maxExtraSeconds,
      weightFactor
    }) => {
      for (let index = 0; index < unique.length; index += 2) {
        const batch = unique.slice(index, index + 2);
        const start = performance.now();
        const completed = await evaluate(batch);
        const ms = performance.now() - start;
        measuredMs += ms;
        completed.forEach((route) => known.set(routeKey(route), { route, ms: ms / batch.length }));
      }
      if (trip.waypoints.length) {
        const start = performance.now();
        const initial = trip.profiles[profileKey({ shareFactor: 0.8, weightFactor })].routes;
        const [reference] = initial;
        const next =
          trip.profiles[profileKey({ shareFactor: 0.6, weightFactor: 1.4 })]?.routes ?? [];
        const seen = createCandidateSet();
        await findRouteWaypoints({
          reference,
          candidates: EXTENDED ? [...initial, ...next].filter(seen.add) : unique.slice(0, 7),
          evaluator,
          weights,
          wind,
          extraSeconds: maxExtraSeconds,
          limit: WAYPOINT_LIMIT,
          remainingMs: () => 10_000
        }).catch((error) => {
          if (error.status !== 504) throw error;
        });
        waypointMs = performance.now() - start;
      }
      return {
        routes: unique.map((route) => known.get(routeKey(route)).route),
        ...evaluator.result()
      };
    }
  });
  return { known, waypointMs, measuredMs };
}

function summarize(routes, weights, maxExtraSeconds, search, referenceRoute) {
  const choice = selectWeightedRoute(routes, weights, { maxExtraSeconds, referenceRoute });
  const chosen = choice.selected ?? choice.fastest;
  const penalty = (route) =>
    hasRequiredExposure(route, weights) ? exposurePenalty(route, weights) : null;
  return {
    ...search,
    valid:
      search.withinTime ??
      routes.filter((route) => route.duration <= choice.fastest.duration + maxExtraSeconds).length,
    fastest: penalty(choice.fastest),
    chosen: penalty(chosen),
    extraMinutes: (choice.additionalDurationSeconds ?? 0) / 60,
    status: choice.status,
    winnerPosition: choice.selected ? (search.winnerPosition ?? routes.indexOf(chosen) + 1) : null
  };
}

async function replay(trip, metrics, variant, policy, warmed = new Map()) {
  const { known, waypointMs } = metrics;
  const { input, profiles, waypoints } = trip;
  const { weights } = input;
  const weightFactor = alternativesWeightFactor(input.extraMinutes);
  const maxExtraSeconds = input.extraMinutes * 60;
  const time = timeline();
  let calls = 0;
  let reuse = 0;
  let associationMs = 0;
  const included = {};
  async function send(key, row, options) {
    if (!row) throw new Error(`Missing response: ${key}`);
    if (warmed.has(key)) {
      reuse += 1;
      options?.onReuse?.();
      return warmed.get(key);
    }
    calls += 1;
    if (options?.budget) Object.assign(options.budget, { calls: options.budget.calls + 1 });
    const left = (options?.deadline ?? Infinity) - time.now();
    await time.wait(Math.min(left, row.durationMs));
    if (left < row.durationMs) throw deadlineError();
    if (row.error) throw Object.assign(new Error('Recorded provider error'), { status: row.error });
    included[key] = row.routes;
    return row.routes;
  }
  async function evaluate(routes, remaining) {
    const charge = Math.max(
      1,
      Math.round(routes.reduce((cost, route) => cost + known.get(routeKey(route)).ms, 0))
    );
    const left = remaining?.() ?? Infinity;
    await time.wait(Math.min(left, charge));
    associationMs += Math.min(left, charge);
    if (left < charge) throw deadlineError();
    return routes.map((route) => ({
      ...known.get(routeKey(route)).route,
      geometry: route.geometry
    }));
  }
  const context = {
    evaluator: { points: {}, result: () => ({}) },
    evaluate,
    weights,
    weightFactor,
    maxExtraSeconds
  };
  const providers = {
    alternatives: (_, options) => {
      const key = profileKey(options);
      return send(key, profiles[key], options);
    },
    via: (_, waypoint, options) =>
      send(
        viaKey(waypoint),
        waypoints.find((row) => viaKey(row.waypoint) === viaKey(waypoint)),
        options
      ),
    findWaypoints: async ({ limit, remainingMs }) => {
      const charge = Math.round(waypointMs ?? 0);
      if (remainingMs() < charge) throw deadlineError();
      await time.wait(charge);
      return waypoints.slice(0, limit).map(({ waypoint }) => waypoint);
    },
    clock: time.now,
    active: () => 1,
    prioritizeWaypoints: variant !== `${VERSION}-profiles-first`,
    readCache: () =>
      [...warmed]
        .filter(([key]) => key.split('/').length === 3)
        .map(([key, routes]) => {
          const [shareFactor, savedWeightFactor] = key.split('/').map(Number);
          return {
            profile: { share_factor: shareFactor, weight_factor: savedWeightFactor },
            routes
          };
        }),
    runWithin: async (work, remaining) => {
      if (remaining() <= 0) throw deadlineError();
      return work();
    },
    config: { waypointLimit: WAYPOINT_LIMIT, parallel: 2, ...policy }
  };
  let result;
  if (variant === 'V0' || variant === 'V1') {
    const candidates = await providers.alternatives(null, {
      shareFactor: 0.8,
      weightFactor,
      targetCount: variant === 'V0' ? 2 : 3
    });
    const seen = createCandidateSet();
    const routes = await evaluate(candidates.filter(seen.add));
    result = summarize(routes, weights, maxExtraSeconds, {
      received: candidates.length,
      unique: routes.length,
      evaluated: routes.length,
      duplicates: candidates.length - routes.length,
      stopReason: 'one_request'
    });
  } else {
    const search = variant === 'V4' ? searchV4 : searchRouteCandidates;
    const outcome = await search(context, providers);
    result = summarize(
      outcome.routes,
      weights,
      maxExtraSeconds,
      outcome.search,
      outcome.referenceRoute
    );
  }
  return { ...result, calls, reuse, latencyMs: time.now(), associationMs, included };
}

const percentile = (numbers, fraction) => {
  const ordered = [...numbers].sort((a, b) => a - b);
  return ordered[Math.max(0, Math.ceil(ordered.length * fraction) - 1)];
};
function avg(numbers) {
  const valid = numbers.filter(Number.isFinite);
  return valid.length ? valid.reduce((a, b) => a + b, 0) / valid.length : null;
}
function aggregate(rows) {
  return {
    trips: rows.length,
    received: avg(rows.map((row) => row.received)),
    unique: avg(rows.map((row) => row.unique)),
    maxUnique: Math.max(...rows.map((row) => row.unique)),
    valid: avg(rows.map((row) => row.valid)),
    duplicates: avg(rows.map((row) => row.duplicates)),
    meanPenalty: avg(rows.map((row) => row.chosen)),
    meanFastestPenalty: avg(rows.map((row) => row.fastest)),
    meanImprovementOverV1: avg(rows.map((row) => row.gainV1)),
    improvedOverV1: rows.filter((row) => row.gainV1 > 0.001).length,
    worseThanV1: rows.filter((row) => row.gainV1 < -0.001).length,
    winnerFourthOrLater: rows.filter((row) => row.winnerPosition >= 4).length,
    fastestOnly: rows.filter((row) => row.status !== 'selected').length,
    calls: rows.reduce((total, row) => total + row.calls, 0),
    reused: rows.reduce((total, row) => total + row.reuse, 0),
    medianMs: percentile(
      rows.map((row) => row.latencyMs),
      0.5
    ),
    p95Ms: percentile(
      rows.map((row) => row.latencyMs),
      0.95
    ),
    stops: rows.reduce((totals, row) => {
      const reason = row.stopReason ?? 'v4';
      return { ...totals, [reason]: (totals[reason] ?? 0) + 1 };
    }, {})
  };
}

async function main(recording, output) {
  const raw = JSON.parse(await readFile(recording, 'utf8'));
  const all = {};
  const trips = [];
  const cpu = process.cpuUsage();
  const wall = performance.now();
  function store(name, { included: _included, ...row }, before, initial) {
    const difference = (reference) =>
      Number.isFinite(reference?.chosen) && Number.isFinite(row.chosen)
        ? reference.chosen - row.chosen
        : null;
    const result = { ...row, gainV0: difference(before), gainV1: difference(initial) };
    (all[name] ??= []).push(result);
    return result;
  }
  for (const trip of raw.trips) {
    const timing = await measure(trip);
    const before = await replay(trip, timing, 'V0');
    const initial = await replay(trip, timing, 'V1');
    const legacy = await replay(trip, timing, 'V4', BASELINE);
    const preferred = await replay(trip, timing, VERSION, PREFERRED);
    const profilesFirst = await replay(trip, timing, `${VERSION}-profiles-first`, PREFERRED);
    const warmed = await replay(
      trip,
      timing,
      VERSION,
      PREFERRED,
      new Map(Object.entries(preferred.included))
    );
    const variants = {
      V0: store('V0', before, before, initial),
      V1: store('V1', initial, before, initial),
      V4: store('V4', legacy, before, initial),
      [VERSION]: store(VERSION, preferred, before, initial),
      [`${VERSION}-profiles-first`]: store(
        `${VERSION}-profiles-first`,
        profilesFirst,
        before,
        initial
      ),
      [`${VERSION}-warm`]: store(`${VERSION}-warm`, warmed, before, initial)
    };
    for (const policy of OPTIONS) {
      const key = identifier(policy);
      const outcome =
        key === identifier(PREFERRED) ? preferred : await replay(trip, timing, VERSION, policy);
      store(key, outcome, before, initial);
    }
    trips.push({
      name: trip.name,
      group: trip.group,
      previous: trip.previous,
      weights: trip.input.weights,
      margin: trip.input.extraMinutes,
      variants
    });
    process.stderr.write(`Evaluated ${trips.length}/${raw.trips.length}\n`);
  }
  const elapsedCpu = process.cpuUsage(cpu);
  const statusCounts = raw.requests.reduce(
    (statuses, { status }) => ({
      ...statuses,
      [status ?? 'network_error']: (statuses[status ?? 'network_error'] ?? 0) + 1
    }),
    {}
  );
  await writeFile(
    output,
    `${JSON.stringify(
      {
        capture: {
          calls: raw.requests.length,
          statusCounts,
          peakRollingMinute: Math.max(
            ...raw.requests.map(
              ({ time }, index) =>
                raw.requests.slice(0, index + 1).filter((row) => time - row.time < 60_000).length
            )
          )
        },
        resources: {
          maxRssKiB: process.resourceUsage().maxRSS,
          userCpuMs: elapsedCpu.user / 1000,
          systemCpuMs: elapsedCpu.system / 1000,
          wallMs: Math.round(performance.now() - wall)
        },
        policies: { V4: BASELINE, [VERSION]: PREFERRED },
        summary: Object.fromEntries(
          Object.entries(all).map(([name, rows]) => [name, aggregate(rows)])
        ),
        trips
      },
      null,
      2
    )}\n`
  );
}

main(process.argv[2], process.argv[3])
  .catch((error) => {
    process.stderr.write(`Replay stopped: ${error.stack}\n`);
    process.exitCode = 1;
  })
  .finally(() => sequelize.close());
