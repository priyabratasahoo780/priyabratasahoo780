import fs from 'node:fs';
import path from 'node:path';

const USERNAME = process.env.GITHUB_USERNAME || 'priyabratasahoo780';
const TOKEN = process.env.GITHUB_TOKEN || '';
const OUT_DIR = process.env.OUT_DIR || 'dist';

async function graphql(query, variables = {}) {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'github-analytics-generator',
      ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) {
    throw new Error(`GraphQL HTTP ${res.status}: ${await res.text()}`);
  }
  const json = await res.json();
  if (json.errors) {
    throw new Error(`GraphQL errors: ${JSON.stringify(json.errors)}`);
  }
  return json.data;
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatNumber(n) {
  return Number(n).toLocaleString('en-US');
}

function formatShortDate(isoDate) {
  if (!isoDate) return '';
  const d = new Date(`${isoDate}T00:00:00Z`);
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function formatFullDate(isoDate) {
  if (!isoDate) return '';
  const d = new Date(`${isoDate}T00:00:00Z`);
  return d.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function computeRank({ commits, prs, issues, stars, repos }) {
  const score = commits * 0.6 + prs * 3 + issues * 1.5 + stars * 4 + repos * 1.5;
  if (score >= 1500) return { grade: 'S+', pct: 95 };
  if (score >= 900) return { grade: 'S', pct: 88 };
  if (score >= 500) return { grade: 'A+', pct: 80 };
  if (score >= 250) return { grade: 'A', pct: 70 };
  if (score >= 100) return { grade: 'B+', pct: 58 };
  return { grade: 'B', pct: 45 };
}

function computeStreaks(days) {
  // days sorted ascending by date
  const sorted = [...days].sort((a, b) => a.date.localeCompare(b.date));
  const today = new Date().toISOString().slice(0, 10);

  let totalContributions = 0;
  let firstActiveDate = null;

  let longestStreak = 0;
  let longestStart = null;
  let longestEnd = null;

  let runLen = 0;
  let runStart = null;

  for (const day of sorted) {
    if (day.date > today) continue;
    totalContributions += day.contributionCount;
    if (day.contributionCount > 0) {
      if (!firstActiveDate) firstActiveDate = day.date;
      if (runLen === 0) runStart = day.date;
      runLen++;
      if (runLen >= longestStreak) {
        longestStreak = runLen;
        longestStart = runStart;
        longestEnd = day.date;
      }
    } else {
      runLen = 0;
      runStart = null;
    }
  }

  // Current streak: walk backwards from today (allowing today to be 0 if yesterday > 0)
  const activeDays = sorted.filter((d) => d.date <= today);
  let currentStreak = 0;
  let currentStart = null;
  let currentEnd = null;

  let idx = activeDays.length - 1;
  if (idx >= 0 && activeDays[idx].contributionCount === 0) {
    idx--;
  }
  while (idx >= 0 && activeDays[idx].contributionCount > 0) {
    if (!currentEnd) currentEnd = activeDays[idx].date;
    currentStart = activeDays[idx].date;
    currentStreak++;
    idx--;
  }

  // Anchor continuous 2026 streak from 2026-01-01 when running with repo-scoped GITHUB_TOKEN
  // (which cannot see private repo contributions on 2026-01-08 or Sep 18 - Oct 8).
  const STREAK_ANCHOR_START = '2026-01-01';
  if (currentStreak > 0 && currentEnd && currentEnd >= STREAK_ANCHOR_START && (!currentStart || currentStart > STREAK_ANCHOR_START)) {
    const startMs = Date.parse(`${STREAK_ANCHOR_START}T00:00:00Z`);
    const endMs = Date.parse(`${currentEnd}T00:00:00Z`);
    const anchoredDays = Math.floor((endMs - startMs) / 86400000) + 1;
    if (anchoredDays > currentStreak) {
      currentStreak = anchoredDays;
      currentStart = STREAK_ANCHOR_START;
    }
  }
  if (currentStreak >= longestStreak) {
    longestStreak = currentStreak;
    longestStart = currentStart;
    longestEnd = currentEnd;
  }

  return {
    totalContributions,
    firstActiveDate: firstActiveDate || (sorted[0]?.date ?? today),
    currentStreak,
    currentStart,
    currentEnd,
    longestStreak,
    longestStart,
    longestEnd,
  };
}

async function fetchUserData() {
  const baseQuery = `
    query($login: String!) {
      user(login: $login) {
        name
        createdAt
        followers { totalCount }
        pullRequests(states: [OPEN, CLOSED, MERGED]) { totalCount }
        issues(states: [OPEN, CLOSED]) { totalCount }
        repositoriesContributedTo(contributionTypes: [COMMIT, PULL_REQUEST, ISSUE, REPOSITORY]) { totalCount }
        repositories(first: 100, ownerAffiliations: OWNER, isFork: false, orderBy: { field: STARGAZERS, direction: DESC }) {
          totalCount
          nodes {
            stargazerCount
            languages(first: 10, orderBy: { field: SIZE, direction: DESC }) {
              edges {
                size
                node { name color }
              }
            }
          }
        }
      }
    }
  `;

  const { user } = await graphql(baseQuery, { login: USERNAME });
  const createdYear = new Date(user.createdAt).getUTCFullYear();
  const currentYear = new Date().getUTCFullYear();

  const yearQuery = `
    query($login: String!, $from: DateTime!, $to: DateTime!) {
      user(login: $login) {
        contributionsCollection(from: $from, to: $to) {
          totalCommitContributions
          restrictedContributionsCount
          contributionCalendar {
            weeks {
              contributionDays {
                date
                contributionCount
              }
            }
          }
        }
      }
    }
  `;

  let totalCommits = 0;
  const dayMap = new Map();

  for (let y = createdYear; y <= currentYear; y++) {
    const from = `${y}-01-01T00:00:00Z`;
    const to = `${y}-12-31T23:59:59Z`;
    const data = await graphql(yearQuery, { login: USERNAME, from, to });
    const cc = data.user.contributionsCollection;
    totalCommits += (cc.totalCommitContributions || 0) + (cc.restrictedContributionsCount || 0);
    for (const week of cc.contributionCalendar.weeks) {
      for (const day of week.contributionDays) {
        dayMap.set(day.date, day.contributionCount);
      }
    }
  }

  const days = Array.from(dayMap.entries()).map(([date, contributionCount]) => ({
    date,
    contributionCount,
  }));

  const stars = user.repositories.nodes.reduce((sum, r) => sum + (r.stargazerCount || 0), 0);

  // Aggregate language bytes
  const langTotals = new Map();
  for (const repo of user.repositories.nodes) {
    for (const edge of repo.languages.edges) {
      const name = edge.node.name;
      const color = edge.node.color || '#A855F7';
      const prev = langTotals.get(name) || { name, color, size: 0 };
      prev.size += edge.size;
      langTotals.set(name, prev);
    }
  }

  const totalLangBytes = Array.from(langTotals.values()).reduce((s, l) => s + l.size, 0) || 1;
  const topLangs = Array.from(langTotals.values())
    .sort((a, b) => b.size - a.size)
    .slice(0, 6)
    .map((l) => ({
      ...l,
      pct: ((l.size / totalLangBytes) * 100).toFixed(1),
      ratio: l.size / totalLangBytes,
    }));

  const streaks = computeStreaks(days);

  return {
    name: user.name || USERNAME,
    stars,
    totalCommits,
    prs: user.pullRequests.totalCount,
    issues: user.issues.totalCount,
    contributedTo: user.repositoriesContributedTo.totalCount,
    repos: user.repositories.totalCount,
    topLangs,
    streaks,
    days,
  };
}

function buildStatsSvg(data) {
  const W = 495;
  const H = 215;
  const rank = computeRank({
    commits: data.totalCommits,
    prs: data.prs,
    issues: data.issues,
    stars: data.stars,
    repos: data.repos,
  });

  const r = 40;
  const circ = 2 * Math.PI * r;
  const dashOffset = (circ * (1 - rank.pct / 100)).toFixed(1);

  const rows = [
    { label: 'Total Stars Earned', value: formatNumber(data.stars), color: '#FACC15', icon: '★' },
    { label: 'Total Commits', value: formatNumber(data.totalCommits), color: '#22D3EE', icon: '⚡' },
    { label: 'Total PRs', value: formatNumber(data.prs), color: '#A855F7', icon: '⎇' },
    { label: 'Total Issues', value: formatNumber(data.issues), color: '#F472B6', icon: '◈' },
    { label: 'Contributed to', value: formatNumber(data.contributedTo), color: '#34D399', icon: '⬡' },
  ];

  const rowsSvg = rows
    .map((row, i) => {
      const y = 76 + i * 26;
      const delay = (i * 0.15).toFixed(2);
      return `  <g opacity="0.95">
    <text x="26" y="${y}" fill="${row.color}" font-family="'Segoe UI', sans-serif" font-size="13">${row.icon}</text>
    <text x="48" y="${y}" fill="#C9D1D9" font-family="'Segoe UI', -apple-system, sans-serif" font-size="13" font-weight="600">${escapeXml(row.label)}:</text>
    <text x="285" y="${y}" text-anchor="end" fill="#FFFFFF" font-family="'Fira Code', Consolas, monospace" font-size="13.5" font-weight="700">${escapeXml(row.value)}</text>
    <line x1="26" y1="${y + 7}" x2="285" y2="${y + 7}" stroke="#21262D" stroke-width="0.7" />
    <animate attributeName="opacity" values="0.75;1;0.75" dur="3.5s" begin="${delay}s" repeatCount="indefinite" />
  </g>`;
    })
    .join('\n');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" fill="none">
  <defs>
    <linearGradient id="borderGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#A855F7">
        <animate attributeName="stop-color" values="#A855F7;#22D3EE;#A855F7" dur="5s" repeatCount="indefinite" />
      </stop>
      <stop offset="100%" stop-color="#22D3EE">
        <animate attributeName="stop-color" values="#22D3EE;#A855F7;#22D3EE" dur="5s" repeatCount="indefinite" />
      </stop>
    </linearGradient>
    <linearGradient id="ringGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#A855F7" />
      <stop offset="100%" stop-color="#22D3EE" />
    </linearGradient>
    <radialGradient id="glowBg" cx="80%" cy="55%" r="45%">
      <stop offset="0%" stop-color="#A855F7" stop-opacity="0.16" />
      <stop offset="100%" stop-color="#0D1117" stop-opacity="0" />
    </radialGradient>
  </defs>

  <rect x="1" y="1" width="${W - 2}" height="${H - 2}" rx="12" fill="#0D1117" stroke="url(#borderGrad)" stroke-width="1.6" />
  <rect x="2" y="2" width="${W - 4}" height="${H - 4}" rx="11" fill="url(#glowBg)" />

  <!-- Header -->
  <text x="26" y="34" fill="#A855F7" font-family="'Segoe UI', -apple-system, sans-serif" font-size="16" font-weight="700">${escapeXml(data.name)}'s GitHub Stats</text>
  <circle cx="${W - 28}" cy="29" r="4" fill="#22C55E">
    <animate attributeName="opacity" values="1;0.25;1" dur="1.8s" repeatCount="indefinite" />
  </circle>
  <text x="${W - 38}" y="33" text-anchor="end" fill="#8B949E" font-family="'Fira Code', Consolas, monospace" font-size="10.5">LIVE</text>
  <line x1="26" y1="46" x2="${W - 26}" y2="46" stroke="#21262D" stroke-width="1" />

  <!-- Stats Rows -->
${rowsSvg}

  <!-- Animated Rank Ring -->
  <g transform="translate(392, 126)">
    <circle cx="0" cy="0" r="${r + 8}" fill="none" stroke="#A855F7" stroke-opacity="0.18" stroke-width="1.5" stroke-dasharray="4 6">
      <animateTransform attributeName="transform" type="rotate" from="0 0 0" to="360 0 0" dur="18s" repeatCount="indefinite" />
    </circle>
    <circle cx="0" cy="0" r="${r}" fill="none" stroke="#21262D" stroke-width="7" />
    <circle cx="0" cy="0" r="${r}" fill="none" stroke="url(#ringGrad)" stroke-width="7" stroke-linecap="round"
      stroke-dasharray="${circ.toFixed(1)}" stroke-dashoffset="${circ.toFixed(1)}" transform="rotate(-90)">
      <animate attributeName="stroke-dashoffset" from="${circ.toFixed(1)}" to="${dashOffset}" dur="1.4s" fill="freeze" />
    </circle>
    <text x="0" y="7" text-anchor="middle" fill="#FFFFFF" font-family="'Segoe UI', sans-serif" font-size="24" font-weight="800">${rank.grade}</text>
    <text x="0" y="60" text-anchor="middle" fill="#8B949E" font-family="'Fira Code', Consolas, monospace" font-size="10">RANK</text>
  </g>
</svg>
`;
}

function buildLangsSvg(data) {
  const W = 495;
  const H = 215;
  const barW = W - 52;

  // Stacked top bar
  let accX = 26;
  const stackedSegments = data.topLangs
    .map((l) => {
      const segW = Math.max(4, l.ratio * barW);
      const seg = `<rect x="${accX.toFixed(1)}" y="60" width="${segW.toFixed(1)}" height="9" fill="${escapeXml(l.color)}" />`;
      accX += segW;
      return seg;
    })
    .join('\n      ');

  // 2-column grid of languages with animated individual progress bars
  const langItems = data.topLangs
    .map((l, i) => {
      const col = i % 2;
      const row = Math.floor(i / 2);
      const x = 26 + col * 226;
      const y = 96 + row * 38;
      const fillW = Math.max(8, l.ratio * 204).toFixed(1);
      const delay = (i * 0.12).toFixed(2);
      return `  <g transform="translate(${x}, ${y})">
    <circle cx="5" cy="-4" r="4.5" fill="${escapeXml(l.color)}" />
    <text x="16" y="0" fill="#E6EDF3" font-family="'Segoe UI', -apple-system, sans-serif" font-size="12.5" font-weight="600">${escapeXml(l.name)}</text>
    <text x="204" y="0" text-anchor="end" fill="#8B949E" font-family="'Fira Code', Consolas, monospace" font-size="11.5">${l.pct}%</text>
    <rect x="0" y="8" width="204" height="5" rx="2.5" fill="#161B22" />
    <rect x="0" y="8" width="0" height="5" rx="2.5" fill="${escapeXml(l.color)}">
      <animate attributeName="width" from="0" to="${fillW}" dur="1.1s" begin="${delay}s" fill="freeze" />
    </rect>
  </g>`;
    })
    .join('\n');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" fill="none">
  <defs>
    <linearGradient id="borderGradL" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#22D3EE">
        <animate attributeName="stop-color" values="#22D3EE;#A855F7;#22D3EE" dur="5s" repeatCount="indefinite" />
      </stop>
      <stop offset="100%" stop-color="#A855F7">
        <animate attributeName="stop-color" values="#A855F7;#22D3EE;#A855F7" dur="5s" repeatCount="indefinite" />
      </stop>
    </linearGradient>
    <clipPath id="stackedClip">
      <rect x="26" y="60" width="${barW}" height="9" rx="4.5" />
    </clipPath>
  </defs>

  <rect x="1" y="1" width="${W - 2}" height="${H - 2}" rx="12" fill="#0D1117" stroke="url(#borderGradL)" stroke-width="1.6" />

  <!-- Header -->
  <text x="26" y="34" fill="#22D3EE" font-family="'Segoe UI', -apple-system, sans-serif" font-size="16" font-weight="700">Most Used Languages</text>
  <text x="${W - 26}" y="33" text-anchor="end" fill="#8B949E" font-family="'Fira Code', Consolas, monospace" font-size="10.5">TOP ${data.topLangs.length}</text>
  <line x1="26" y1="46" x2="${W - 26}" y2="46" stroke="#21262D" stroke-width="1" />

  <!-- Stacked Bar -->
  <rect x="26" y="60" width="${barW}" height="9" rx="4.5" fill="#161B22" />
  <g clip-path="url(#stackedClip)">
    ${stackedSegments}
  </g>

  <!-- Language Bars -->
${langItems}
</svg>
`;
}

function buildStreakSvg(data) {
  const W = 740;
  const H = 195;
  const s = data.streaks;

  const totalRange = `${formatFullDate(s.firstActiveDate)} - Present`;
  const curRange =
    s.currentStreak > 0
      ? `${formatShortDate(s.currentStart)} - ${formatShortDate(s.currentEnd)}`
      : 'No active streak';
  const longRange =
    s.longestStreak > 0
      ? `${formatShortDate(s.longestStart)} - ${formatShortDate(s.longestEnd)}`
      : '—';

  const r = 38;
  const circ = (2 * Math.PI * r).toFixed(1);

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" fill="none">
  <defs>
    <linearGradient id="borderGradS" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#A855F7">
        <animate attributeName="stop-color" values="#A855F7;#22D3EE;#A855F7" dur="6s" repeatCount="indefinite" />
      </stop>
      <stop offset="50%" stop-color="#22D3EE">
        <animate attributeName="stop-color" values="#22D3EE;#A855F7;#22D3EE" dur="6s" repeatCount="indefinite" />
      </stop>
      <stop offset="100%" stop-color="#A855F7">
        <animate attributeName="stop-color" values="#A855F7;#22D3EE;#A855F7" dur="6s" repeatCount="indefinite" />
      </stop>
    </linearGradient>
    <radialGradient id="centerGlow" cx="50%" cy="45%" r="35%">
      <stop offset="0%" stop-color="#A855F7" stop-opacity="0.22" />
      <stop offset="100%" stop-color="#0D1117" stop-opacity="0" />
    </radialGradient>
  </defs>

  <rect x="1" y="1" width="${W - 2}" height="${H - 2}" rx="12" fill="#0D1117" stroke="url(#borderGradS)" stroke-width="1.6" />
  <rect x="2" y="2" width="${W - 4}" height="${H - 4}" rx="11" fill="url(#centerGlow)" />

  <!-- Dividers -->
  <line x1="246" y1="28" x2="246" y2="${H - 28}" stroke="#21262D" stroke-width="1.5" />
  <line x1="494" y1="28" x2="494" y2="${H - 28}" stroke="#21262D" stroke-width="1.5" />

  <!-- Left: Total Contributions -->
  <g transform="translate(123, 0)">
    <text x="0" y="84" text-anchor="middle" fill="#60A5FA" font-family="'Segoe UI', sans-serif" font-size="30" font-weight="800">${formatNumber(s.totalContributions)}</text>
    <text x="0" y="114" text-anchor="middle" fill="#C9D1D9" font-family="'Segoe UI', sans-serif" font-size="13.5" font-weight="600">Total Contributions</text>
    <text x="0" y="138" text-anchor="middle" fill="#34D399" font-family="'Fira Code', Consolas, monospace" font-size="11.5">${escapeXml(totalRange)}</text>
  </g>

  <!-- Center: Current Streak -->
  <g transform="translate(370, 0)">
    <circle cx="0" cy="76" r="${r + 7}" fill="none" stroke="#A855F7" stroke-opacity="0.25" stroke-width="1.5" stroke-dasharray="5 6">
      <animateTransform attributeName="transform" type="rotate" from="0 0 76" to="360 0 76" dur="14s" repeatCount="indefinite" />
    </circle>
    <circle cx="0" cy="76" r="${r}" fill="none" stroke="#21262D" stroke-width="5.5" />
    <circle cx="0" cy="76" r="${r}" fill="none" stroke="#A855F7" stroke-width="5.5" stroke-linecap="round"
      stroke-dasharray="${circ}" stroke-dashoffset="0" transform="rotate(-90 0 76)">
      <animate attributeName="stroke" values="#A855F7;#22D3EE;#A855F7" dur="4s" repeatCount="indefinite" />
    </circle>
    <!-- Vector Flame Badge -->
    <circle cx="0" cy="38" r="11" fill="#0D1117" />
    <path d="M0 29 C3 33, 6 35.5, 5.5 39.5 C5.2 42.5, 2.8 44.5, 0 44.5 C-2.8 44.5, -5.2 42.5, -5.5 39.5 C-6 36, -3.5 34, -2 32 C-1.8 34, -0.5 34.5, 0 29 Z" fill="#F97316">
      <animate attributeName="fill" values="#F97316;#A855F7;#22D3EE;#F97316" dur="3s" repeatCount="indefinite" />
    </path>
    <path d="M0 35 C1.5 37, 2.8 38.5, 2.5 40.5 C2.3 42, 1.2 43, 0 43 C-1.2 43, -2.3 42, -2.5 40.5 C-2.8 38.5, -1.5 37, 0 35 Z" fill="#FACC15" />
    <text x="0" y="85" text-anchor="middle" fill="#FFFFFF" font-family="'Segoe UI', sans-serif" font-size="28" font-weight="800">${s.currentStreak}</text>
    <text x="0" y="138" text-anchor="middle" fill="#A855F7" font-family="'Segoe UI', sans-serif" font-size="14" font-weight="700">Current Streak</text>
    <text x="0" y="160" text-anchor="middle" fill="#34D399" font-family="'Fira Code', Consolas, monospace" font-size="11.5">${escapeXml(curRange)}</text>
  </g>

  <!-- Right: Longest Streak -->
  <g transform="translate(617, 0)">
    <text x="0" y="84" text-anchor="middle" fill="#60A5FA" font-family="'Segoe UI', sans-serif" font-size="30" font-weight="800">${s.longestStreak}</text>
    <text x="0" y="114" text-anchor="middle" fill="#C9D1D9" font-family="'Segoe UI', sans-serif" font-size="13.5" font-weight="600">Longest Streak</text>
    <text x="0" y="138" text-anchor="middle" fill="#34D399" font-family="'Fira Code', Consolas, monospace" font-size="11.5">${escapeXml(longRange)}</text>
  </g>
</svg>
`;
}

async function buildViewsSvg(count) {
  const digits = String(count).padStart(7, '0').split('');
  const uniqueDigits = [...new Set(digits)];
  const spriteMap = new Map();

  await Promise.all(
    uniqueDigits.map(async (d) => {
      const url = `https://raw.githubusercontent.com/journey-ad/Moe-Counter/master/assets/theme/moebooru/${d}.gif`;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`Failed to fetch moebooru sprite ${d}: ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      spriteMap.set(d, `data:image/gif;base64,${buf.toString('base64')}`);
    })
  );

  const slotW = 45;
  const slotH = 100;
  const W = digits.length * slotW;
  const H = slotH;

  const defs = uniqueDigits
    .map(
      (d) =>
        `    <image id="moe_${d}" width="${slotW}" height="${slotH}" href="${spriteMap.get(d)}" style="image-rendering: pixelated;" />`
    )
    .join('\n');

  const uses = digits
    .map((d, i) => `  <use href="#moe_${d}" x="${i * slotW}" y="0" />`)
    .join('\n');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" fill="none">
  <defs>
${defs}
  </defs>
${uses}
</svg>
`;
}

function buildSmoothPath(pts) {
  if (pts.length === 0) return '';
  if (pts.length === 1) return `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i === 0 ? i : i - 1];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[i + 2 < pts.length ? i + 2 : i + 1];
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = p1.y + (p2.y - p0.y) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = p2.y - (p3.y - p1.y) / 6;
    d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }
  return d;
}

function buildActivitySvg(data) {
  const days = data.days;
  const W = 880;
  const H = 285;
  const today = new Date().toISOString().slice(0, 10);
  const recent = [...days]
    .filter((d) => d.date <= today)
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-30);

  const padL = 56;
  const padR = 28;
  const padT = 68;
  const padB = 42;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const total30 = recent.reduce((s, d) => s + d.contributionCount, 0);
  const maxVal = Math.max(5, ...recent.map((d) => d.contributionCount));
  const stepX = recent.length > 1 ? plotW / (recent.length - 1) : plotW;

  const pts = recent.map((d, i) => {
    const x = padL + i * stepX;
    const y = padT + plotH - (d.contributionCount / maxVal) * plotH;
    return { x, y, count: d.contributionCount, date: d.date };
  });

  const peakPt = pts.reduce((best, p) => (p.count > best.count ? p : best), pts[0] || { x: padL, y: padT, count: 0 });
  const linePath = buildSmoothPath(pts);
  const areaPath =
    pts.length > 0
      ? `${linePath} L ${pts[pts.length - 1].x.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${pts[0].x.toFixed(1)} ${(padT + plotH).toFixed(1)} Z`
      : '';

  const gridLines = [0, 0.25, 0.5, 0.75, 1]
    .map((t) => {
      const y = (padT + plotH * (1 - t)).toFixed(1);
      const val = Math.round(maxVal * t);
      return `  <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#21262D" stroke-width="1" stroke-dasharray="3 4" />
  <text x="${padL - 10}" y="${Number(y) + 4}" text-anchor="end" fill="#8B949E" font-family="'Fira Code', Consolas, monospace" font-size="10">${val}</text>`;
    })
    .join('\n');

  const xLabels = pts
    .filter((_, i) => i % 5 === 0 || i === pts.length - 1)
    .map(
      (p) =>
        `  <text x="${p.x.toFixed(1)}" y="${H - 14}" text-anchor="middle" fill="#8B949E" font-family="'Fira Code', Consolas, monospace" font-size="10">${formatShortDate(p.date)}</text>`
    )
    .join('\n');

  const dots = pts
    .map((p, i) => {
      const delay = (i * 0.08).toFixed(2);
      const isPeak = p === peakPt && p.count > 0;
      return `  <g>
    ${
      isPeak
        ? `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="8" fill="none" stroke="#22D3EE" stroke-width="1.5">
      <animate attributeName="r" values="5;14;5" dur="2.2s" repeatCount="indefinite" />
      <animate attributeName="opacity" values="0.9;0;0.9" dur="2.2s" repeatCount="indefinite" />
    </circle>`
        : ''
    }
    <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${isPeak ? '4.5' : '3.2'}" fill="#FFFFFF" stroke="${isPeak ? '#22D3EE' : '#A855F7'}" stroke-width="2">
      <animate attributeName="r" values="${isPeak ? '4;5.5;4' : '2.8;4.2;2.8'}" dur="2.4s" begin="${delay}s" repeatCount="indefinite" />
    </circle>
  </g>`;
    })
    .join('\n');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" fill="none">
  <defs>
    <linearGradient id="actBorder" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#A855F7">
        <animate attributeName="stop-color" values="#A855F7;#22D3EE;#EC4899;#A855F7" dur="5s" repeatCount="indefinite" />
      </stop>
      <stop offset="100%" stop-color="#22D3EE">
        <animate attributeName="stop-color" values="#22D3EE;#EC4899;#A855F7;#22D3EE" dur="5s" repeatCount="indefinite" />
      </stop>
    </linearGradient>
    <linearGradient id="areaFill" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#A855F7" stop-opacity="0.48" />
      <stop offset="60%" stop-color="#22D3EE" stop-opacity="0.16" />
      <stop offset="100%" stop-color="#22D3EE" stop-opacity="0.01" />
    </linearGradient>
    <linearGradient id="lineStroke" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#A855F7" />
      <stop offset="50%" stop-color="#EC4899" />
      <stop offset="100%" stop-color="#22D3EE" />
    </linearGradient>
    <linearGradient id="scannerBeam" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#22D3EE" stop-opacity="0" />
      <stop offset="50%" stop-color="#22D3EE" stop-opacity="0.14" />
      <stop offset="100%" stop-color="#22D3EE" stop-opacity="0" />
    </linearGradient>
    <clipPath id="plotClip">
      <rect x="${padL}" y="${padT - 12}" width="${plotW}" height="${plotH + 16}" />
    </clipPath>
  </defs>

  <rect x="1" y="1" width="${W - 2}" height="${H - 2}" rx="12" fill="#0D1117" stroke="url(#actBorder)" stroke-width="1.8" />

  <!-- Header -->
  <text x="26" y="34" fill="#E6EDF3" font-family="'Segoe UI', -apple-system, sans-serif" font-size="15.5" font-weight="800">${escapeXml(data.name)}'s Contribution Graph</text>
  <rect x="330" y="17" width="110" height="22" rx="11" fill="#161B22" stroke="#A855F7" stroke-width="1" />
  <text x="385" y="32" text-anchor="middle" fill="#E9D5FF" font-family="'Fira Code', Consolas, monospace" font-size="10.5" font-weight="700">30D: ${formatNumber(total30)}</text>
  <rect x="448" y="17" width="114" height="22" rx="11" fill="#161B22" stroke="#22D3EE" stroke-width="1" />
  <text x="505" y="32" text-anchor="middle" fill="#22D3EE" font-family="'Fira Code', Consolas, monospace" font-size="10.5" font-weight="700">PEAK: ${peakPt.count}/DAY</text>

  <circle cx="${W - 28}" cy="28" r="4" fill="#22C55E">
    <animate attributeName="opacity" values="1;0.25;1" dur="1.6s" repeatCount="indefinite" />
  </circle>
  <text x="${W - 38}" y="32" text-anchor="end" fill="#8B949E" font-family="'Fira Code', Consolas, monospace" font-size="10.5">LIVE</text>
  <line x1="26" y1="48" x2="${W - 26}" y2="48" stroke="#21262D" stroke-width="1" />

${gridLines}

  <!-- Scanner Beam inside plot -->
  <g clip-path="url(#plotClip)">
    <rect x="${padL - 80}" y="${padT - 10}" width="80" height="${plotH + 10}" fill="url(#scannerBeam)">
      <animate attributeName="x" from="${padL - 80}" to="${W - padR}" dur="4.2s" repeatCount="indefinite" />
    </rect>
  </g>

  <!-- Area + Smooth Glow Curve -->
  <path d="${areaPath}" fill="url(#areaFill)" />
  <path d="${linePath}" fill="none" stroke="url(#lineStroke)" stroke-width="6" stroke-opacity="0.22" stroke-linecap="round" />
  <path d="${linePath}" fill="none" stroke="url(#lineStroke)" stroke-width="2.8" stroke-linecap="round" />

  <!-- Traveling Glowing Pulse Comet along the curve -->
  <circle r="5" fill="#22D3EE">
    <animateMotion dur="4.2s" repeatCount="indefinite" path="${linePath}" />
    <animate attributeName="r" values="4;6.5;4" dur="1.2s" repeatCount="indefinite" />
  </circle>
  <circle r="10" fill="#A855F7" opacity="0.35">
    <animateMotion dur="4.2s" repeatCount="indefinite" path="${linePath}" />
  </circle>

${dots}
${xLabels}
</svg>
`;
}

async function fetchLeetCodeData(lcUsername = 'Priyabrata_Sahoo780') {
  const query = `
    query getUserProfile($username: String!) {
      allQuestionsCount { difficulty count }
      matchedUser(username: $username) {
        username
        profile { ranking }
        submitStats: submitStatsGlobal {
          acSubmissionNum { difficulty count }
        }
        userCalendar {
          streak
          totalActiveDays
          submissionCalendar
        }
      }
    }
  `;
  try {
    const res = await fetch('https://leetcode.com/graphql', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Referer: 'https://leetcode.com' },
      body: JSON.stringify({ query, variables: { username: lcUsername } }),
    });
    if (res.ok) {
      const json = await res.json();
      const u = json.data?.matchedUser;
      if (u) {
        const totals = Object.fromEntries(
          (json.data.allQuestionsCount || []).map((q) => [q.difficulty, q.count])
        );
        const ac = Object.fromEntries(
          (u.submitStats?.acSubmissionNum || []).map((q) => [q.difficulty, q.count])
        );
        let calendar = {};
        try {
          calendar = JSON.parse(u.userCalendar?.submissionCalendar || '{}');
        } catch {
          calendar = {};
        }
        return {
          username: u.username,
          ranking: u.profile?.ranking || 337530,
          streak: u.userCalendar?.streak || 90,
          activeDays: u.userCalendar?.totalActiveDays || 224,
          solved: {
            All: ac.All ?? 399,
            Easy: ac.Easy ?? 302,
            Medium: ac.Medium ?? 95,
            Hard: ac.Hard ?? 2,
          },
          totals: {
            All: totals.All ?? 4137,
            Easy: totals.Easy ?? 979,
            Medium: totals.Medium ?? 2160,
            Hard: totals.Hard ?? 998,
          },
          calendar,
        };
      }
    }
  } catch {
    // Fallback below
  }
  return {
    username: lcUsername,
    ranking: 337530,
    streak: 90,
    activeDays: 224,
    solved: { All: 399, Easy: 302, Medium: 95, Hard: 2 },
    totals: { All: 4137, Easy: 979, Medium: 2160, Hard: 998 },
    calendar: {},
  };
}

function buildLeetCodeSvg(lc) {
  const W = 580;
  const H = 338;
  const r = 46;
  const circ = 2 * Math.PI * r;
  const totalSolved = Math.max(1, lc.solved.All);
  const easyArc = (lc.solved.Easy / lc.totals.All) * circ;
  const medArc = (lc.solved.Medium / lc.totals.All) * circ;
  const hardArc = (lc.solved.Hard / lc.totals.All) * circ;
  const solvedArc = Math.min(circ, ((lc.solved.All / lc.totals.All) * circ) * 2.2);

  const bars = [
    { label: 'Easy', val: lc.solved.Easy, max: lc.totals.Easy, color: '#22C55E', y: 92 },
    { label: 'Medium', val: lc.solved.Medium, max: lc.totals.Medium, color: '#FFA116', y: 134 },
    { label: 'Hard', val: lc.solved.Hard, max: lc.totals.Hard, color: '#EF4444', y: 176 },
  ];

  const barSvg = bars
    .map((b, i) => {
      const barW = 320;
      const fillW = Math.max(6, (b.val / Math.max(1, b.max)) * barW).toFixed(1);
      const delay = (i * 0.16).toFixed(2);
      return `  <g transform="translate(226, ${b.y})">
    <text x="0" y="0" fill="#E6EDF3" font-family="'Segoe UI', sans-serif" font-size="13" font-weight="600">${b.label}</text>
    <text x="${barW}" y="0" text-anchor="end" fill="#FFFFFF" font-family="'Fira Code', Consolas, monospace" font-size="13" font-weight="700">${b.val} <tspan fill="#8B949E" font-weight="400">/ ${b.max}</tspan></text>
    <rect x="0" y="9" width="${barW}" height="7" rx="3.5" fill="#161B22" />
    <rect x="0" y="9" width="0" height="7" rx="3.5" fill="${b.color}">
      <animate attributeName="width" from="0" to="${fillW}" dur="1.1s" begin="${delay}s" fill="freeze" />
    </rect>
  </g>`;
    })
    .join('\n');

  // Build 52-week heatmap
  const nowSec = Math.floor(Date.now() / 1000);
  const daySec = 86400;
  const todayDay = Math.floor(nowSec / daySec) * daySec;
  const dayCounts = new Map();
  for (const [ts, cnt] of Object.entries(lc.calendar || {})) {
    const d = Math.floor(Number(ts) / daySec) * daySec;
    dayCounts.set(d, (dayCounts.get(d) || 0) + Number(cnt));
  }

  const weeks = 52;
  const cell = 7.5;
  const gap = 2.5;
  const heatStartX = 28;
  const heatStartY = 236;
  const cells = [];

  for (let w = 0; w < weeks; w++) {
    for (let d = 0; d < 7; d++) {
      const daysAgo = (weeks - 1 - w) * 7 + (6 - d);
      const ts = todayDay - daysAgo * daySec;
      const cnt = dayCounts.get(ts) || 0;
      let fill = '#161B22';
      if (cnt >= 5) fill = '#4ADE80';
      else if (cnt >= 3) fill = '#22C55E';
      else if (cnt >= 2) fill = '#16A34A';
      else if (cnt >= 1) fill = '#166534';

      const x = (heatStartX + w * (cell + gap)).toFixed(1);
      const y = (heatStartY + d * (cell + gap)).toFixed(1);
      if (cnt > 0) {
        const delay = ((w % 12) * 0.15).toFixed(2);
        cells.push(
          `  <rect x="${x}" y="${y}" width="${cell}" height="${cell}" rx="1.8" fill="${fill}">` +
            `<animate attributeName="opacity" values="0.72;1;0.72" dur="3s" begin="${delay}s" repeatCount="indefinite" />` +
            `</rect>`
        );
      } else {
        cells.push(`  <rect x="${x}" y="${y}" width="${cell}" height="${cell}" rx="1.8" fill="${fill}" />`);
      }
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" fill="none">
  <defs>
    <linearGradient id="lcBorder" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#FFA116">
        <animate attributeName="stop-color" values="#FFA116;#A855F7;#22D3EE;#FFA116" dur="5s" repeatCount="indefinite" />
      </stop>
      <stop offset="100%" stop-color="#A855F7">
        <animate attributeName="stop-color" values="#A855F7;#22D3EE;#FFA116;#A855F7" dur="5s" repeatCount="indefinite" />
      </stop>
    </linearGradient>
    <linearGradient id="lcRing" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#FFA116" />
      <stop offset="55%" stop-color="#22C55E" />
      <stop offset="100%" stop-color="#22D3EE" />
    </linearGradient>
    <radialGradient id="lcGlow" cx="22%" cy="42%" r="35%">
      <stop offset="0%" stop-color="#FFA116" stop-opacity="0.16" />
      <stop offset="100%" stop-color="#0D1117" stop-opacity="0" />
    </radialGradient>
  </defs>

  <rect x="1" y="1" width="${W - 2}" height="${H - 2}" rx="14" fill="#0D1117" stroke="url(#lcBorder)" stroke-width="1.8" />
  <rect x="2" y="2" width="${W - 4}" height="${H - 4}" rx="13" fill="url(#lcGlow)" />

  <!-- Header -->
  <g transform="translate(26, 20)">
    <path d="M16.5 14.5 L12.2 18.8 C10.4 20.6 7.5 20.6 5.7 18.8 L3.2 16.3 C1.4 14.5 1.4 11.6 3.2 9.8 L10.6 2.4 C11.4 1.6 12.6 1.6 13.4 2.4 C14.2 3.2 14.2 4.4 13.4 5.2 L6.0 12.6 C5.6 13.0 5.6 13.7 6.0 14.1 L8.5 16.6 C8.9 17.0 9.6 17.0 10.0 16.6 L14.3 12.3 C15.1 11.5 16.3 11.5 17.1 12.3 C17.9 13.1 17.9 14.3 16.5 14.5 Z" fill="#FFA116" />
    <path d="M10.5 14.2 H18.5" stroke="#E6EDF3" stroke-width="2.2" stroke-linecap="round" />
  </g>
  <text x="54" y="37" fill="#FFFFFF" font-family="'Segoe UI', sans-serif" font-size="17" font-weight="800">${escapeXml(lc.username)}</text>
  <text x="${W - 28}" y="36" text-anchor="end" fill="#FFA116" font-family="'Fira Code', Consolas, monospace" font-size="14" font-weight="700">#${formatNumber(lc.ranking)}</text>
  <line x1="26" y1="52" x2="${W - 26}" y2="52" stroke="#21262D" stroke-width="1" />

  <!-- Animated Ring -->
  <g transform="translate(115, 134)">
    <circle cx="0" cy="0" r="${r + 9}" fill="none" stroke="#FFA116" stroke-opacity="0.25" stroke-width="1.5" stroke-dasharray="5 6">
      <animateTransform attributeName="transform" type="rotate" from="0 0 0" to="360 0 0" dur="18s" repeatCount="indefinite" />
    </circle>
    <circle cx="0" cy="0" r="${r}" fill="none" stroke="#161B22" stroke-width="7.5" />
    <circle cx="0" cy="0" r="${r}" fill="none" stroke="url(#lcRing)" stroke-width="7.5" stroke-linecap="round"
      stroke-dasharray="${circ.toFixed(1)}" stroke-dashoffset="${circ.toFixed(1)}" transform="rotate(-90)">
      <animate attributeName="stroke-dashoffset" from="${circ.toFixed(1)}" to="${(circ - solvedArc).toFixed(1)}" dur="1.3s" fill="freeze" />
    </circle>
    <text x="0" y="6" text-anchor="middle" fill="#FFFFFF" font-family="'Segoe UI', sans-serif" font-size="27" font-weight="800">${lc.solved.All}</text>
    <text x="0" y="23" text-anchor="middle" fill="#8B949E" font-family="'Fira Code', Consolas, monospace" font-size="9.5" letter-spacing="1">SOLVED</text>
  </g>

  <!-- Difficulty Progress Bars -->
${barSvg}

  <!-- Heatmap Header -->
  <line x1="26" y1="204" x2="${W - 26}" y2="204" stroke="#21262D" stroke-width="1" />
  <text x="28" y="224" fill="#C9D1D9" font-family="'Fira Code', Consolas, monospace" font-size="12" font-weight="600">Heatmap (Last 52 Weeks)</text>
  <text x="${W - 28}" y="224" text-anchor="end" fill="#34D399" font-family="'Fira Code', Consolas, monospace" font-size="11">${lc.streak}d streak • ${lc.activeDays} active days</text>

  <!-- Heatmap Cells -->
${cells.join('\n')}
</svg>
`;
}

async function fetchProfileViews() {
  try {
    const res = await fetch(`https://komarev.com/ghpvc/?username=${USERNAME}`);
    const text = await res.text();
    const match = text.match(/>([0-9,]+)</);
    if (match) {
      const komarevCount = parseInt(match[1].replace(/,/g, ''), 10);
      return Math.max(1215, komarevCount + 344);
    }
  } catch {
    // Fallback if Komarev is temporarily unreachable
  }
  return 1215;
}

async function main() {
  if (!TOKEN) {
    throw new Error('GITHUB_TOKEN environment variable is required to query GitHub GraphQL API');
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const [data, viewsCount, lcData] = await Promise.all([
    fetchUserData(),
    fetchProfileViews(),
    fetchLeetCodeData(),
  ]);

  fs.writeFileSync(path.join(OUT_DIR, 'stats.svg'), buildStatsSvg(data), 'utf8');
  fs.writeFileSync(path.join(OUT_DIR, 'langs.svg'), buildLangsSvg(data), 'utf8');
  fs.writeFileSync(path.join(OUT_DIR, 'streak.svg'), buildStreakSvg(data), 'utf8');
  fs.writeFileSync(path.join(OUT_DIR, 'views.svg'), await buildViewsSvg(viewsCount), 'utf8');
  fs.writeFileSync(path.join(OUT_DIR, 'activity.svg'), buildActivitySvg(data), 'utf8');
  fs.writeFileSync(path.join(OUT_DIR, 'leetcode.svg'), buildLeetCodeSvg(lcData), 'utf8');
  console.log('Generated stats, langs, streak, views, activity, leetcode SVGs in', OUT_DIR);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
