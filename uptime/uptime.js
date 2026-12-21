// status.mattfor.com: uptime for the Relaxy! bot, its sites and services, and mattfor.com.
//
// Feeds: uptime.json (relaxy-health's ledger, lib/uptime-history.js) and bot.json (the bot fleet,
// relaxy.xyz/status.json). Several incidents within five minutes of each other are shown as one,
// and short blips with nothing written about them fold into a single line per month.

(() => {
    'use strict';

    const FEED = 'uptime.json';
    const BOT_FEED = 'bot.json';
    const REFRESH_MS = 30000;
    const BOT_REFRESH_MS = 60000;
    const BACKOFF_MAX_MS = 120000;
    const MERGE_WITHIN_MS = 5 * 60 * 1000;
    const BLIP_SECONDS = 120;

    const $ = (id) => document.getElementById(id);

    const esc = (value) =>
        String(value ?? '').replace(
            /[&<>"']/g,
            (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
        );

    // --- formatting --------------------------------------------------------------------------------

    const duration = (seconds) => {
        if (seconds == null || !Number.isFinite(seconds)) {
            return '-';
        }
        if (seconds < 60) {
            return `${Math.max(1, Math.round(seconds))}s`;
        }

        const m = Math.round(seconds / 60);

        if (m < 60) {
            return `${m}m`;
        }

        const h = Math.floor(m / 60);

        if (h < 24) {
            return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
        }

        const d = Math.floor(h / 24);

        return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
    };

    const relative = (value) => {
        const seconds = (Date.now() - (typeof value === 'number' ? value : Date.parse(value))) / 1000;

        if (!Number.isFinite(seconds)) {
            return '';
        }
        if (seconds < 45) {
            return 'just now';
        }
        return `${duration(seconds)} ago`;
    };

    // Rounded down, so 99.996 never reads as 100%.
    const uptimeText = (value, digits = 2) => {
        if (value == null || !Number.isFinite(value)) {
            return '–';
        }
        if (value >= 100) {
            return '100%';
        }

        const factor = 10 ** digits;

        return `${(Math.floor(value * factor) / factor).toFixed(digits)}%`;
    };

    const msText = (value) => {
        if (value == null || !Number.isFinite(value)) {
            return '–';
        }
        if (value >= 1000) {
            return `${(value / 1000).toFixed(1)} s`;
        }
        return `${Math.round(value)} ms`;
    };

    const compact = (value) =>
        Number.isFinite(value)
            ? new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(value)
            : '–';

    const dateTime = (iso) =>
        new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

    const dayText = (date) =>
        new Date(`${date}T12:00:00Z`).toLocaleDateString(undefined, {
            weekday: 'short',
            day: 'numeric',
            month: 'short',
            year: 'numeric'
        });

    const timeOf = (iso) => new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

    const inFuture = (iso) => {
        const seconds = (Date.parse(iso) - Date.now()) / 1000;

        return seconds < 60 ? 'starting now' : `in ${duration(seconds)}`;
    };

    const listJoin = (items) =>
        items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

    const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

    // --- tooltip -----------------------------------------------------------------------------------

    const tip = $('tip');

    const showTip = (text, x, y) => {
        tip.textContent = text;
        tip.style.opacity = '1';

        const box = tip.getBoundingClientRect();

        tip.style.left = `${Math.min(window.innerWidth - box.width - 8, Math.max(8, x - box.width / 2))}px`;
        tip.style.top = `${y - box.height - 12 < 8 ? y + 22 : y - box.height - 12}px`;
    };

    const hideTip = () => {
        tip.style.opacity = '0';
    };

    document.addEventListener('pointermove', (event) => {
        const target = event.target.closest?.('[data-tip]');

        if (target) {
            showTip(target.getAttribute('data-tip'), event.clientX, event.clientY);
        } else {
            hideTip();
        }
    });

    document.addEventListener('focusin', (event) => {
        const target = event.target.closest?.('[data-tip]');

        if (target) {
            const rect = target.getBoundingClientRect();

            showTip(target.getAttribute('data-tip'), rect.left + rect.width / 2, rect.top);
        }
    });

    document.addEventListener('focusout', hideTip);
    window.addEventListener('scroll', hideTip, { passive: true });

    // --- theme -------------------------------------------------------------------------------------

    // --- state -------------------------------------------------------------------------------------

    let data = null;
    let bot = null;
    let period = window.innerWidth < 640 ? 30 : 90;
    let site = 'all';
    const showBlips = new Set();
    let showOlder = false;
    const openServices = new Set();
    const openIncidents = new Set();

    const PERIOD_KEY = { 7: 'days7', 30: 'days30', 90: 'window' };

    const serviceState = (service) => {
        if (service.online === true) {
            return service.performance?.state === 'slow' ? 'slow' : 'up';
        }
        if (service.online === false) {
            return 'down';
        }
        return 'unknown';
    };

    const STATE_WORD = { up: 'Up', slow: 'Slow', down: 'Down', unknown: 'No data' };

    // an uptime figure that is worth a second look gets a colour (and stays readable without it)
    const uptimeClass = (value) => (value == null ? '' : value < 99 ? ' is-bad' : value < 99.9 ? ' is-low' : '');

    const periodUptime = (service) => service.uptime?.[PERIOD_KEY[period]]?.uptimePercent ?? null;

    const typicalMs = (service) => service.latency?.p50WindowMs ?? service.latency?.avgWindowMs ?? null;

    // --- incidents: merge what happened together, fold the blips -----------------------------------

    const IMPACT_RANK = { maintenance: 0, minor: 1, major: 2, critical: 3 };
    const CAUSE_RANK = [
        'power-loss',
        'internet-outage',
        'home-network',
        'network-down',
        'host-reboot',
        'self-restart',
        'host-wide',
        'database-unreachable',
        'unresponsive',
        'bot-offline'
    ];

    const causeRank = (code) => {
        const index = CAUSE_RANK.indexOf(code);

        return index < 0 ? CAUSE_RANK.length : index;
    };

    const affectedOf = (incident) => {
        if (incident.scope === 'host' && Array.isArray(incident.children) && incident.children.length) {
            return incident.children.map((child) => ({
                key: child.key,
                name: child.name,
                seconds: child.durationSeconds,
                ongoing: child.ongoing
            }));
        }

        return incident.service
            ? [
                  {
                      key: incident.service,
                      name: incident.serviceName,
                      seconds: incident.durationSeconds,
                      ongoing: incident.ongoing
                  }
              ]
            : [];
    };

    const groupEvents = (incidents) => {
        const now = Date.now();
        const list = incidents
            .map((incident) => ({
                ...incident,
                s: Date.parse(incident.startedAt),
                e: incident.endedAt ? Date.parse(incident.endedAt) : now
            }))
            .sort((a, b) => a.s - b.s);
        const events = [];

        for (const incident of list) {
            // A server restart just after a long outage of one service is its own event.
            const event = events.find(
                (item) =>
                    incident.s <= item.e + MERGE_WITHIN_MS &&
                    incident.e >= item.s - MERGE_WITHIN_MS &&
                    !(
                        incident.scope === 'host' &&
                        incident.s >= item.e &&
                        item.e - item.s > MERGE_WITHIN_MS &&
                        !item.members.some((m) => m.scope === 'host')
                    )
            );

            if (event) {
                event.members.push(incident);
                event.s = Math.min(event.s, incident.s);
                event.e = Math.max(event.e, incident.e);
            } else {
                events.push({ members: [incident], s: incident.s, e: incident.e });
            }
        }

        return events
            .map((event) => {
                const members = event.members;
                // The incident that explains most of it leads: a server-wide one counts triple, so a restart
                // names the event, but a 1-minute restart inside a 2-hour bot update does not.
                const weight = (m) => Math.max(1, m.durationSeconds ?? 0) * (m.scope === 'host' ? 3 : 1);
                const lead = [...members].sort(
                    (a, b) =>
                        weight(b) - weight(a) ||
                        causeRank(a.causeCode) - causeRank(b.causeCode) ||
                        (IMPACT_RANK[b.impact] ?? 0) - (IMPACT_RANK[a.impact] ?? 0) ||
                        (b.durationSeconds ?? 0) - (a.durationSeconds ?? 0)
                )[0];

                const affected = new Map();

                for (const member of members) {
                    for (const item of affectedOf(member)) {
                        const known = affected.get(item.key);

                        if (!known || (item.seconds ?? 0) > (known.seconds ?? 0)) {
                            affected.set(item.key, item);
                        }
                    }
                }

                const serviceNames = [...new Set(members.filter((m) => m.scope !== 'host').map((m) => m.serviceName))];
                const title =
                    members.some((m) => m.scope === 'host') || serviceNames.length <= 1
                        ? lead.title
                        : `${listJoin(serviceNames)} outage`;
                const impact = members.reduce(
                    (worst, m) => ((IMPACT_RANK[m.impact] ?? 1) > (IMPACT_RANK[worst] ?? 1) ? m.impact : worst),
                    members[0].impact ?? 'minor'
                );
                const ongoing = members.some((m) => m.ongoing);
                const notes = [...new Set(members.map((m) => m.note).filter(Boolean))];
                const resolutions = [...new Set(members.map((m) => m.resolution).filter(Boolean))];
                const reports = [...new Set(members.map((m) => m.report).filter(Boolean))];
                const updates = members
                    .flatMap((m) => m.updates ?? [])
                    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
                const sites = [...new Set(members.flatMap((m) => m.sites ?? []))];
                const spanSeconds = Math.round((event.e - event.s) / 1000);
                const written =
                    notes.length ||
                    resolutions.length ||
                    reports.length ||
                    updates.length ||
                    members.some((m) => m.manual || m.annotated);

                return {
                    id: lead.id,
                    members,
                    lead,
                    title,
                    cause: lead.cause,
                    causeCode: lead.causeCode,
                    confidence: lead.causeConfidence,
                    impact,
                    ongoing,
                    startedAt: new Date(event.s).toISOString(),
                    endedAt: ongoing ? null : new Date(event.e).toISOString(),
                    spanSeconds,
                    downText:
                        lead.outages > 1
                            ? `${lead.durationText} down across ${lead.outages} drops`
                            : duration(spanSeconds),
                    periods: lead.periods?.length > 1 ? lead.periods : null,
                    affected: [...affected.values()],
                    sites: sites.length ? sites : ['relaxy'],
                    notes,
                    resolutions,
                    reports,
                    updates,
                    maintenance: members.every((m) => m.impact === 'maintenance' || m.causeCode === 'maintenance'),
                    plannedEnd: lead.plannedEnd ?? null,
                    blip: !ongoing && !written && impact === 'minor' && spanSeconds <= BLIP_SECONDS
                };
            })
            .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
    };

    // --- rendering ---------------------------------------------------------------------------------

    const ICON = {
        ok: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
        slow: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8"/><path d="M12 7.5V12l3 2"/></svg>',
        down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 6v7.5M12 18h.01"/></svg>',
        maintenance:
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.6 2.6-2.4-.6-.6-2.4Z"/></svg>',
        loading:
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 6v.01M12 12v.01M12 18v.01"/></svg>'
    };

    const renderBanner = (events) => {
        const banner = $('banner');
        const overall = data.overall;
        const stale = Date.now() - Date.parse(data.generatedAt) > 180000;
        const down = data.services.filter((s) => s.online === false);
        const slow = data.services.filter((s) => serviceState(s) === 'slow');
        let kind;
        let title;
        let sub;

        if (stale) {
            [kind, title, sub] = [
                'loading',
                'Status unknown',
                `The monitor last reported ${relative(data.generatedAt)}. The server may be offline.`
            ];
        } else if (overall.status === 'major') {
            [kind, title, sub] = [
                'down',
                'Major outage',
                `${listJoin(down.map((s) => s.name))} ${down.length === 1 ? 'is' : 'are'} down.`
            ];
        } else if (overall.status === 'partial' || down.length) {
            [kind, title, sub] = [
                'down',
                down.length === 1 ? `${down[0].name} is down` : 'Some services are down',
                `${listJoin(down.map((s) => s.name))}. Everything else is running.`
            ];
        } else if (overall.status === 'maintenance') {
            const work = events.filter((e) => e.ongoing && e.maintenance);
            const ends = work
                .map((e) => e.plannedEnd)
                .filter(Boolean)
                .sort()
                .at(-1);

            [kind, title, sub] = [
                'maintenance',
                'Maintenance in progress',
                `${work.length ? listJoin(work.map((e) => e.title)) : 'Some services may be briefly unavailable'}${ends ? `, until about ${timeOf(ends)}` : ''}.`
            ];
        } else if (overall.status === 'degraded') {
            [kind, title, sub] = [
                'slow',
                'Slower than usual',
                overall.network ??
                    (slow.length
                        ? `${listJoin(slow.map((s) => s.name))} ${slow.length === 1 ? 'is' : 'are'} answering slowly.`
                        : 'Some services are answering slowly.')
            ];
        } else {
            const last = events.find((e) => !e.ongoing);
            const quiet = last
                ? `No incidents for ${duration((Date.now() - Date.parse(last.endedAt)) / 1000)}`
                : 'No incidents on record';

            [kind, title, sub] = ['ok', 'All systems operational', quiet];
        }

        banner.className = `banner is-${kind}`;
        $('bannerIcon').innerHTML = ICON[kind];
        $('bannerTitle').textContent = title;
        $('bannerSub').textContent = `${sub}${stale ? '' : ` · checked ${relative(data.generatedAt)}`}`;
    };

    const renderActive = (events) => {
        const live = events.filter((e) => e.ongoing);

        const upcoming = data.scheduled ?? [];

        $('active').hidden = !live.length && !upcoming.length;
        $('active').innerHTML =
            live
                .map((e) => {
                    const latest = e.updates.at(-1);
                    const until = e.maintenance && e.plannedEnd ? ` · until ${esc(timeOf(e.plannedEnd))}` : '';

                    return (
                        `<div class="live-incident is-${esc(e.maintenance ? 'maintenance' : e.impact)}"><h3>${e.maintenance ? '<span class="chip is-maintenance">Maintenance</span> ' : ''}${esc(e.title)}</h3>` +
                        `<p>${esc(latest?.body ?? e.notes[0] ?? e.cause ?? '')}</p>` +
                        `<p class="panel-note">Started ${esc(dateTime(e.startedAt))} (${esc(relative(e.startedAt))})${until}${e.affected.length ? ` · ${esc(listJoin(e.affected.map((a) => a.name)))}` : ''}</p></div>`
                    );
                })
                .join('') +
            // planned maintenance that has not started yet (incident maintenance start --at ...)
            upcoming
                .map(
                    (m) =>
                        `<div class="live-incident is-maintenance is-upcoming"><h3><span class="chip is-maintenance">Upcoming</span> ${esc(m.title)}</h3>` +
                        (m.cause ? `<p>${esc(m.cause)}</p>` : '') +
                        `<p class="panel-note">${esc(dateTime(m.startsAt))} (${esc(inFuture(m.startsAt))})${m.endsAt ? ` to ${esc(timeOf(m.endsAt))}, about ${esc(duration((Date.parse(m.endsAt) - Date.parse(m.startsAt)) / 1000))}` : ''} · ${esc(m.serviceName ?? 'Several services')}</p></div>`
                )
                .join('');
    };

    const renderBot = () => {};

    const GROUPS = [
        { name: 'Relaxy! bot', keys: ['bot', 'dashboard', 'database'] },
        { name: 'Relaxy! websites', keys: ['website', 'cdn'] },
        { name: 'Chat', keys: ['matrix', 'matrixApi', 'irc'] },
        { name: 'Games', keys: ['minecraft'] },
        { name: 'mattfor.com', site: 'mattfor' }
    ];

    const groupServices = () => {
        const placed = new Set();
        const groups = GROUPS.map((group) => {
            const services = data.services.filter(
                (s) => !placed.has(s.key) && (group.site ? s.site === group.site : group.keys.includes(s.key))
            );

            services.forEach((s) => placed.add(s.key));
            return { name: group.name, services };
        });

        const rest = data.services.filter((s) => !placed.has(s.key));

        for (const category of new Set(rest.map((s) => s.category))) {
            groups.push({ name: category, services: rest.filter((s) => s.category === category) });
        }

        return groups.filter((g) => g.services.length);
    };

    const DAY_WORD = {
        up: 'No downtime',
        degraded: 'Slower than usual',
        partial: 'Short outage',
        down: 'Outage',
        restart: 'Server restart',
        nodata: 'Not monitored'
    };

    const renderBars = (service, events) => {
        const days = (service.days ?? []).slice(-period);
        const mine = events.filter((e) => e.affected.some((a) => a.key === service.key));

        const bars = days
            .map((day) => {
                const from = Date.parse(`${day.date}T00:00:00Z`);
                const that = mine.filter(
                    (e) =>
                        Date.parse(e.startedAt) < from + 86400000 &&
                        (e.endedAt ? Date.parse(e.endedAt) : Date.now()) > from
                );
                const lines = [dayText(day.date), DAY_WORD[day.state] ?? day.state];

                if (day.state !== 'nodata') {
                    lines.push(
                        `${uptimeText(day.uptimePercent, 3)} up${day.downSeconds ? `, ${duration(day.downSeconds)} down` : ''}`
                    );

                    if (day.degradedSeconds) {
                        lines.push(`${duration(day.degradedSeconds)} slower than usual`);
                    }

                    if (day.blipSeconds) {
                        lines.push(`${duration(day.blipSeconds)} of brief drops (2-second heartbeat)`);
                    }

                    const latency = day.p50LatencyMs ?? day.avgLatencyMs;

                    if (latency != null) {
                        lines.push(`${msText(latency)} ${day.p50LatencyMs != null ? 'typical' : 'average'} response`);
                    }
                }

                that.slice(0, 3).forEach((e) => lines.push(`• ${e.title}`));

                return `<span class="b is-${esc(day.state)}" data-tip="${esc(lines.join('\n'))}"></span>`;
            })
            .join('');

        const gap = period > 45 && window.innerWidth < 700 ? '1px' : '2px';

        return (
            `<div class="bars" style="gap:${gap}" role="img" aria-label="${esc(service.name)}, last ${period} days">${bars}</div>` +
            `<div class="bars-foot"><span>${period} days ago</span><span>Today</span></div>`
        );
    };

    const sparkline = (samples) => {
        if (!Array.isArray(samples) || samples.length < 2) {
            return '';
        }

        const values = samples.filter((v) => typeof v === 'number');

        if (!values.length) {
            return '';
        }

        const sorted = [...values].sort((a, b) => a - b);
        const top = Math.max(sorted[Math.floor(sorted.length * 0.98)] * 1.2, 1);
        const step = 100 / (samples.length - 1);
        const y = (v) => (30 - (Math.min(v, top) / top) * 28).toFixed(2);
        let line = '';
        let area = '';
        let gaps = '';
        let run = [];

        const flush = () => {
            if (run.length > 1) {
                line += `M${run.map(([x, v]) => `${x.toFixed(2)},${y(v)}`).join('L')}`;
                area += `M${run[0][0].toFixed(2)},30L${run.map(([x, v]) => `${x.toFixed(2)},${y(v)}`).join('L')}L${run.at(-1)[0].toFixed(2)},30Z`;
            }

            run = [];
        };

        samples.forEach((v, index) => {
            const x = index * step;

            if (typeof v === 'number') {
                run.push([x, v]);
            } else {
                flush();
                gaps += `<rect class="gap" x="${Math.max(0, x - step / 2).toFixed(2)}" y="0" width="${step.toFixed(2)}" height="30"/>`;
            }
        });
        flush();

        return `<svg class="spark" viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true">${gaps}<path class="area" d="${area}"/><path class="line" d="${line}"/></svg>`;
    };

    const renderServiceBody = (service) => {
        const latency = service.latency ?? {};
        const availability = service.availability ?? {};
        const spans = [
            ['Today', 'today'],
            ['7 days', 'days7'],
            ['30 days', 'days30'],
            [`${data.windowDays} days`, 'window']
        ];

        const fact = (label, value, cls = '', tipText = '') =>
            `<div class="fact"${tipText ? ` data-tip="${esc(tipText)}" tabindex="0"` : ''}><span class="label">${esc(label)}</span><span class="value ${cls}">${esc(value)}</span></div>`;

        const uptimeFacts = spans
            .map(([label, key]) => {
                const span = service.uptime?.[key];
                const value = span?.uptimePercent;

                return fact(
                    label,
                    uptimeText(value, 3),
                    value != null && value < 99 ? 'is-down' : value != null && value < 99.9 ? 'is-slow' : '',
                    span ? `${duration(span.downSeconds)} down, ${span.observedPercent ?? '–'}% of it measured` : ''
                );
            })
            .join('');

        const timing = [
            fact('Response now', msText(latency.currentMs)),
            fact(
                'Typical',
                msText(latency.p50WindowMs ?? latency.p50RecentMs),
                '',
                latency.p50WindowMs != null
                    ? `Median over ${compact(latency.histogramSamples)} checks`
                    : 'Median of the last checks'
            ),
            fact('95% within', msText(latency.p95WindowMs ?? latency.p95RecentMs)),
            latency.p99WindowMs != null || latency.p99RecentMs != null
                ? fact('99% within', msText(latency.p99WindowMs ?? latency.p99RecentMs))
                : '',
            latency.jitterRecentMs != null
                ? fact('Jitter', msText(latency.jitterRecentMs), '', 'Average change between consecutive checks')
                : ''
        ].join('');

        const reliability = [
            fact(
                'Outages',
                availability.outages != null ? String(availability.outages) : '–',
                '',
                `In the last ${data.windowDays} days; each network drop counts`
            ),
            fact('Longest', duration(availability.longestOutageSeconds)),
            fact('Typical recovery', duration(availability.meanRecoverySeconds), '', 'Average time to come back'),
            fact('Up for', duration(availability.streakSeconds), '', 'Since the last outage'),
            fact(
                'Measured',
                availability.observedPercent != null ? `${availability.observedPercent}%` : '–',
                '',
                'Share of the window the monitor was running'
            )
        ].join('');

        const slow =
            service.performance?.state === 'slow'
                ? `<p class="svc-note">Answering in ${esc(msText(service.performance.recentMs))}, usually ${esc(msText(service.performance.usualMs))}.</p>`
                : '';

        const spark = sparkline(latency.samples);

        const fleet = service.key === 'bot' ? bot?.bot : null;
        const machine = fleet ? ((fleet.machines ?? []).find((m) => m.online) ?? fleet.machines?.[0]) : null;
        const botFacts = fleet
            ? `<p class="facts-title">The bot right now</p><div class="facts">${[
                  fact('Servers', compact(fleet.totalGuilds)),
                  fact('Users', compact(fleet.totalUsers)),
                  fact('Shards', `${machine?.clustersReady ?? fleet.totalClusters}/${fleet.totalClusters} ready`),
                  fact('Discord ping', msText(fleet.latencyMs)),
                  fact('Database', msText(bot.database?.latencyMs ?? machine?.latency?.databaseMs)),
                  fact(
                      'Running for',
                      machine?.startedAt ? duration((Date.now() - Date.parse(machine.startedAt)) / 1000) : '–'
                  ),
                  fact('Version', fleet.hosts?.[0]?.version ? `v${fleet.hosts[0].version}` : '–')
              ].join('')}</div>`
            : '';

        return (
            `<div class="svc-body">${slow}${botFacts}` +
            `<p class="facts-title">Uptime</p><div class="facts">${uptimeFacts}</div>` +
            `<p class="facts-title">Response time</p><div class="facts">${timing}</div>` +
            (spark
                ? `<div><div class="spark-head"><span>Last ${latency.samples.length} checks</span><span>${esc(msText(latency.avgRecentMs))} average</span></div>${spark}</div>`
                : '') +
            `<p class="facts-title">Outages, last ${esc(data.windowDays)} days</p><div class="facts">${reliability}</div></div>`
        );
    };

    const renderServices = (events) => {
        const groups = groupServices();
        const periodName = period === 90 ? `${data.windowDays} days` : `${period} days`;
        const current = PERIOD_KEY[period];

        $('servicesNote').textContent = `${periodName} · each bar is one day (UTC)`;

        // overview: every span at once, the one the bars show is underlined
        const typical = data.services
            .map(typicalMs)
            .filter((v) => v != null)
            .sort((a, b) => a - b);
        const up = data.services.filter((s) => s.online === true).length;
        const overall = data.overall.uptime ?? {};
        const SPANS = [
            ['today', 'Today'],
            ['days7', '7 days'],
            ['days30', '30 days'],
            ['window', `${data.windowDays} days`]
        ];

        const SHORT = { today: 'today', days7: '7d', days30: '30d', window: `${data.windowDays}d` };

        $('summary').innerHTML = [
            ...SPANS.map(([key, label]) => [
                `Uptime ${SHORT[key]}`,
                uptimeText(overall[key] ?? (key === 'window' ? data.overall.uptimePercent : null), 3),
                key === current,
                uptimeClass(overall[key]),
                `All public services, ${label === 'Today' ? 'today (UTC)' : `last ${label}`}`
            ]),
            [
                'Up now',
                `${up} of ${data.services.length}`,
                false,
                up < data.services.length ? ' is-bad' : '',
                'Services answering right now'
            ],
            [
                'Response',
                typical.length ? msText(typical[Math.floor(typical.length / 2)]) : '–',
                false,
                '',
                'Typical response time, the median across services'
            ]
        ]
            .map(
                ([label, value, isCurrent, cls, about]) =>
                    `<div class="figure${isCurrent ? ' is-current' : ''}" data-tip="${esc(about)}" tabindex="0"><span class="label">${esc(label)}</span><span class="value num${cls}">${esc(value)}</span></div>`
            )
            .join('');

        // services: one row of numbers each, the day bars under it
        const cell = (key) => (key === current ? ' is-current' : '');
        const head =
            '<div class="svc-cols" aria-hidden="true"><span>Service</span><span>Status</span><span>Response</span>' +
            SPANS.map(([key, label]) => `<span class="${cell(key).trim()}">${esc(label)}</span>`).join('') +
            '<span></span></div>';

        $('services').innerHTML =
            `<div class="svc-grid">${head}` +
            groups
                .map(
                    (group) =>
                        `<div class="group"><h3 class="group-head">${esc(group.name)}</h3>` +
                        group.services
                            .map((service) => {
                                const state = serviceState(service);
                                const numbers = SPANS.map(([key, label]) => {
                                    const value = service.uptime?.[key]?.uptimePercent ?? null;

                                    return `<span class="num${cell(key)}${uptimeClass(value)}" data-label="${esc(label)}">${esc(uptimeText(value, 2))}</span>`;
                                }).join('');

                                return (
                                    `<details class="svc" data-key="${esc(service.key)}"${openServices.has(service.key) ? ' open' : ''}><summary>` +
                                    `<div class="svc-row"><span class="svc-name">${esc(service.name)}</span><span class="svc-state is-${state}">${STATE_WORD[state]}</span>` +
                                    `<span class="svc-nums"><span class="num" data-label="Response">${esc(msText(typicalMs(service)))}</span>${numbers}</span><span class="chev" aria-hidden="true"></span></div>` +
                                    renderBars(service, events) +
                                    '</summary>' +
                                    (openServices.has(service.key)
                                        ? renderServiceBody(service)
                                        : '<div class="svc-body" data-lazy></div>') +
                                    '</details>'
                                );
                            })
                            .join('') +
                        '</div>'
                )
                .join('') +
            '</div>';
    };

    const UPDATE_WORD = {
        investigating: 'Investigating',
        identified: 'Identified',
        monitoring: 'Monitoring',
        update: 'Update',
        resolved: 'Resolved'
    };

    const renderIncident = (e) => {
        const sites =
            e.sites.includes('mattfor') && e.sites.includes('relaxy')
                ? '<span class="chip">Relaxy! + mattfor.com</span>'
                : e.sites.includes('mattfor')
                  ? '<span class="chip">mattfor.com</span>'
                  : '';
        const cause = e.cause
            ? `<div><span class="label">Cause</span><p>${e.confidence === 'low' ? 'Probably: ' : ''}${esc(e.cause)}</p></div>`
            : '';
        const affected = e.affected.length
            ? `<div><span class="label">Affected</span><div class="affected">${e.affected.map((a) => `<span class="chip"${a.seconds ? ` data-tip="${esc(`${a.name}: down ${duration(a.seconds)}`)}"` : ''}>${esc(a.name)}</span>`).join('')}</div></div>`
            : '';
        const periods = e.periods
            ? `<div><span class="label">Drops</span><p>${e.periods
                  .slice(0, 12)
                  .map(
                      (p) =>
                          `${esc(new Date(p.startedAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }))} (${esc(p.durationText ?? duration(p.durationSeconds))})`
                  )
                  .join(', ')}${e.periods.length > 12 ? `, and ${e.periods.length - 12} more` : ''}</p></div>`
            : '';
        const timeline = [
            ...e.notes.map((body) => ({ at: e.startedAt, status: 'Note', body })),
            ...e.updates.map((u) => ({ at: u.at, status: UPDATE_WORD[u.status] ?? u.status, body: u.body })),
            ...e.resolutions.map((body) => ({ at: e.lead.resolutionAt ?? e.endedAt, status: 'Resolved', body }))
        ];
        const timelineHtml = timeline.length
            ? `<div><span class="label">Updates</span><ul class="timeline">${timeline.map((t) => `<li><time datetime="${esc(t.at ?? '')}">${esc(t.status)}${t.at ? ` · ${esc(dateTime(t.at))}` : ''}</time>${esc(t.body)}</li>`).join('')}</ul></div>`
            : '';
        const report = e.reports.length
            ? `<div><span class="label">What we found</span>${e.reports.map((r) => `<p>${esc(r)}</p>`).join('')}</div>`
            : '';
        const whenHtml = `<div><span class="label">When</span><p>${esc(dateTime(e.startedAt))} → ${e.endedAt ? esc(dateTime(e.endedAt)) : 'ongoing'} <span class="chip" title="UTC">${esc(e.startedAt.slice(11, 16))} UTC</span></p></div>`;
        const kind = e.maintenance ? 'maintenance' : e.impact;

        return (
            `<details class="incident is-${esc(kind)}${e.ongoing ? ' is-ongoing' : ''}" data-id="${esc(e.id)}"${openIncidents.has(e.id) ? ' open' : ''}><summary>` +
            '<span class="bar" aria-hidden="true"></span>' +
            `<span class="incident-title">${esc(e.title)}</span><span class="incident-len">${e.ongoing ? '<span class="chip is-down">Ongoing</span>' : esc(e.downText)}</span>` +
            `<span class="incident-meta"><span>${esc(dateTime(e.startedAt))}</span>${e.maintenance ? '<span class="chip is-maintenance">Maintenance</span>' : ''}${e.impact !== 'minor' && !e.maintenance ? `<span class="chip${e.impact === 'critical' ? ' is-down' : ''}">${esc(e.impact[0].toUpperCase() + e.impact.slice(1))}</span>` : ''}${sites}${e.affected.length > 1 ? `<span>${e.affected.length} services</span>` : ''}${timeline.length || e.reports.length ? '<span class="chip is-accent">Update</span>' : ''}</span>` +
            `</summary><div class="incident-body">${whenHtml}${cause}${affected}${periods}${timelineHtml}${report}</div></details>`
        );
    };

    const renderIncidents = (events) => {
        const shown = events.filter((e) => site === 'all' || e.sites.includes(site));
        const months = new Map();

        for (const e of shown) {
            const d = new Date(e.startedAt);
            const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

            if (!months.has(key)) {
                months.set(key, {
                    label: d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' }),
                    events: []
                });
            }
            months.get(key).events.push(e);
        }

        const blipCount = shown.filter((e) => e.blip).length;

        $('incidentNote').textContent = shown.length
            ? `${plural(shown.length, 'incident')} in the last ${data.windowDays} days${blipCount ? ` [${blipCount} short]` : ''}`
            : '';

        if (!shown.length) {
            $('incidents').innerHTML =
                `<p class="empty">No incidents${site === 'all' ? '' : ' for this site'} in the last ${data.windowDays} days.</p>`;
            return;
        }

        const cutoff = Date.now() - 14 * 86400000;
        const recentOnes = shown.filter((e) => Date.parse(e.startedAt) >= cutoff);
        const olderOnes = shown.filter((e) => Date.parse(e.startedAt) < cutoff);
        const byMonth = (list) => {
            const map = new Map();

            for (const e of list) {
                const d = new Date(e.startedAt);
                const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

                if (!map.has(key)) {
                    map.set(key, {
                        label: d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' }),
                        events: []
                    });
                }
                map.get(key).events.push(e);
            }

            return map;
        };
        const monthHtml = (map, prefix) =>
            [...map.entries()]
                .map(([monthKey, month]) => {
                    const key = `${prefix}${monthKey}`;
                    const real = month.events.filter((e) => !e.blip);
                    const blips = month.events.filter((e) => e.blip);
                    const downSeconds = month.events.reduce((sum, e) => sum + (e.ongoing ? 0 : e.spanSeconds), 0);
                    const open = showBlips.has(key);
                    const list = open ? month.events : real;
                    const blipLine = blips.length
                        ? `<div class="blips"><span>${plural(blips.length, 'short blip')} under ${BLIP_SECONDS / 60} minutes${open ? ' shown' : ' hidden'}</span><button type="button" data-blips="${key}">${open ? 'Hide' : 'Show'}</button></div>`
                        : '';

                    return (
                        `<div class="month"><div class="month-head"><h3>${esc(month.label)}</h3><span>${plural(month.events.length, 'incident')} · ${esc(duration(downSeconds))} in total</span></div>` +
                        list.map(renderIncident).join('') +
                        blipLine +
                        '</div>'
                    );
                })
                .join('');

        $('incidents').innerHTML =
            (recentOnes.length
                ? monthHtml(byMonth(recentOnes), 'r')
                : '<p class="empty">No incidents in the last 2 weeks.</p>') +
            (olderOnes.length
                ? `<details class="older"${showOlder ? ' open' : ''}><summary>Older incidents (${olderOnes.length})</summary>${monthHtml(byMonth(olderOnes), 'o')}</details>`
                : '');
    };

    const render = () => {
        if (!data) {
            return;
        }

        const events = groupEvents(data.incidents ?? []);

        renderBanner(events);
        renderActive(events);
        renderBot();
        renderServices(events);
        renderIncidents(events);

        $('stamp').textContent = `Updated ${relative(data.generatedAt)} · refreshes every ${REFRESH_MS / 1000} seconds`;
        document
            .querySelectorAll('#periodSwitch [data-period]')
            .forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.period) === period)));
        document
            .querySelectorAll('#siteSwitch [data-site]')
            .forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.site === site)));
    };

    // --- interaction -------------------------------------------------------------------------------

    document.addEventListener('click', (event) => {
        const periodButton = event.target.closest('[data-period]');

        if (periodButton) {
            period = Number(periodButton.dataset.period);
            render();
            return;
        }

        const siteButton = event.target.closest('[data-site]');

        if (siteButton) {
            site = siteButton.dataset.site;
            render();
            return;
        }

        const blipButton = event.target.closest('[data-blips]');

        if (blipButton) {
            const key = blipButton.dataset.blips;

            if (showBlips.has(key)) {
                showBlips.delete(key);
            } else {
                showBlips.add(key);
            }

            render();
        }
    });

    // remember what is open across refreshes, and fill a service's details the first time it opens
    document.addEventListener(
        'toggle',
        (event) => {
            const node = event.target;

            if (node.matches?.('.svc')) {
                const key = node.dataset.key;

                if (node.open) {
                    openServices.add(key);

                    const lazy = node.querySelector('[data-lazy]');
                    const service = data?.services.find((s) => s.key === key);

                    if (lazy && service) {
                        lazy.outerHTML = renderServiceBody(service);
                    }
                } else {
                    openServices.delete(key);
                }
            } else if (node.matches?.('.older')) {
                showOlder = node.open;
            } else if (node.matches?.('.incident')) {
                if (node.open) {
                    openIncidents.add(node.dataset.id);
                } else {
                    openIncidents.delete(node.dataset.id);
                }
            }
        },
        true
    );

    // --- loading -----------------------------------------------------------------------------------

    let backoff = REFRESH_MS;

    const load = async () => {
        try {
            const response = await fetch(FEED, { cache: 'no-store' });

            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }

            data = await response.json();
            backoff = REFRESH_MS;
            render();
        } catch (error) {
            backoff = Math.min(BACKOFF_MAX_MS, backoff * 2);

            if (!data) {
                $('banner').className = 'banner is-loading';
                $('bannerIcon').innerHTML = ICON.loading;
                $('bannerTitle').textContent = 'Status unavailable';
                $('bannerSub').textContent =
                    `The status report could not be loaded (${error.message}). Trying again shortly.`;
            }
        }

        setTimeout(load, document.hidden ? Math.max(backoff, 60000) : backoff);
    };

    const loadBot = async () => {
        try {
            const response = await fetch(BOT_FEED, { cache: 'no-store' });

            bot = response.ok ? await response.json() : null;
        } catch {
            bot = null;
        }

        if (data && openServices.has('bot')) {
            render();
        }

        setTimeout(loadBot, BOT_REFRESH_MS);
    };

    document.addEventListener('visibilitychange', () => {
        if (!document.hidden && data) {
            render();
        }
    });

    let resizeTimer = null;

    window.addEventListener('resize', () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(render, 200);
    });

    load();
    loadBot();
})();
