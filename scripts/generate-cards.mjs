#!/usr/bin/env node
// Generates the profile SVG cards (stats, languages, streak, projects) from the GitHub GraphQL API.
// Self-hosted on purpose: the public github-readme-stats instances are rate-limited or down,
// and this keeps the cards in the portfolio palette. Node >= 20, no dependencies.
//
// Usage: GH_TOKEN=xxx node scripts/generate-cards.mjs [outDir]

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const LOGIN = process.env.GH_LOGIN || "GBOHOUILI";
const TOKEN = process.env.GH_TOKEN;
const NPM_PACKAGE = "zero-to-one-ai";
const OUT_DIR = process.argv[2] || "dist";

// Portfolio palette (src/index.css, dark theme).
const C = {
  bg: "#101318",
  card: "#191D24",
  border: "#262B35",
  primary: "#10B981",
  glow: "#34D399",
  text: "#F2F2F2",
  muted: "#8F96A3",
};
const FONT = "'Segoe UI', Ubuntu, 'Helvetica Neue', Sans-Serif";

// Markup and notebook outputs inflate byte counts without reflecting code written.
const HIDDEN_LANGUAGES = new Set(["HTML", "CSS", "SCSS", "Jupyter Notebook"]);

const PROJECTS = [
  {
    repo: "ai-agent",
    title: "Zero-To-One AI",
    description:
      "Open-source AI agent CLI published on npm. 7 LLM providers with automatic key rotation, offline mode via Ollama, per-project memory and 24 dev commands.",
    tags: ["Node.js", "LLM Agents", "CLI", "npm"],
  },
  {
    repo: "mon_compagnon_api",
    title: "Mon Compagnon API",
    description:
      "Production-grade API for a senior-care marketplace in Benin: ES256 JWT, argon2, encryption keys, rate limiting, S3 storage and OpenAPI docs.",
    tags: ["NestJS", "Prisma", "PostgreSQL", "Docker"],
  },
  {
    repo: "ca_tient",
    title: "Catient (Ça tient ?)",
    description:
      "Business-idea stress test: AI proposes the assumptions, a deterministic engine computes the scenarios, mobile-money paywall via FedaPay. FR / EN.",
    tags: ["Next.js", "NestJS", "AI", "FedaPay"],
  },
  {
    repo: "zero-to-one-resto-api",
    title: "Restaurant SaaS API",
    description:
      "Multi-establishment backend to digitalise restaurants: REST APIs, business logic, data management and third-party integrations.",
    tags: ["NestJS", "TypeScript", "Multi-tenant", "Docker"],
  },
  {
    repo: "feteasy",
    title: "FêteEasy",
    description:
      "Event-planning app in production: personalised invitation cards sent to guests on WhatsApp, QR-code access control, guest management.",
    tags: ["Next.js", "MongoDB", "NextAuth", "WhatsApp"],
  },
  {
    repo: "gdelt-benin-events",
    title: "GDELT Benin Analytics",
    description:
      "Big-data pipeline on 10 years of world news about Benin: BigQuery extraction, article scraping, sentiment and trend analysis, dashboard.",
    tags: ["BigQuery", "Python", "Scraping", "Data"],
  },
];

// ---------- data ----------

async function graphql(query, variables) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { Authorization: `bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const body = await res.json();
  if (!res.ok || body.errors) throw new Error(JSON.stringify(body.errors || body));
  return body.data;
}

async function fetchProfile() {
  const { user } = await graphql(
    `query($login: String!) {
      user(login: $login) {
        createdAt
        pullRequests { totalCount }
        repositories(ownerAffiliations: OWNER, privacy: PUBLIC, isFork: false, first: 100) {
          totalCount
          nodes {
            name stargazerCount
            languages(first: 10, orderBy: { field: SIZE, direction: DESC }) {
              edges { size node { name color } }
            }
          }
        }
      }
    }`,
    { login: LOGIN },
  );
  return user;
}

// contributionsCollection is capped at one year per call, so walk year by year since signup.
async function fetchContributionDays(createdAt) {
  const days = [];
  const now = new Date();
  let from = new Date(createdAt);
  while (from < now) {
    const to = new Date(Math.min(now, new Date(from).setFullYear(from.getFullYear() + 1)));
    const { user } = await graphql(
      `query($login: String!, $from: DateTime!, $to: DateTime!) {
        user(login: $login) {
          contributionsCollection(from: $from, to: $to) {
            contributionCalendar { weeks { contributionDays { date contributionCount } } }
          }
        }
      }`,
      { login: LOGIN, from: from.toISOString(), to: to.toISOString() },
    );
    for (const w of user.contributionsCollection.contributionCalendar.weeks) days.push(...w.contributionDays);
    from = to;
  }
  // Year windows share boundary days: keep one entry per date.
  const byDate = new Map(days.map((d) => [d.date, d.contributionCount]));
  return [...byDate.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, count]) => ({ date, count }));
}

async function fetchNpmDownloads() {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const res = await fetch(`https://api.npmjs.org/downloads/point/2020-01-01:${today}/${NPM_PACKAGE}`);
    return (await res.json()).downloads ?? null;
  } catch {
    return null;
  }
}

async function fetchRepo(name) {
  const { repository } = await graphql(
    `query($owner: String!, $name: String!) {
      repository(owner: $owner, name: $name) {
        url stargazerCount forkCount primaryLanguage { name color }
      }
    }`,
    { owner: LOGIN, name },
  );
  return repository;
}

function computeStreaks(days) {
  const today = new Date().toISOString().slice(0, 10);
  let longest = 0, run = 0, longestEnd = null;
  for (const d of days) {
    run = d.count > 0 ? run + 1 : 0;
    if (run > longest) { longest = run; longestEnd = d.date; }
  }
  // Today not contributed yet does not break the current streak.
  let i = days.length - 1;
  if (i >= 0 && days[i].date === today && days[i].count === 0) i--;
  let current = 0;
  while (i >= 0 && days[i].count > 0) { current++; i--; }
  const total = days.reduce((s, d) => s + d.count, 0);
  const lastYear = days.slice(-365).reduce((s, d) => s + d.count, 0);
  return { current, longest, longestEnd, total, lastYear };
}

function aggregateLanguages(repos) {
  const totals = new Map();
  for (const r of repos) {
    for (const { size, node } of r.languages.edges) {
      if (HIDDEN_LANGUAGES.has(node.name)) continue;
      const cur = totals.get(node.name) || { size: 0, color: node.color || C.muted };
      cur.size += size;
      totals.set(node.name, cur);
    }
  }
  const sum = [...totals.values()].reduce((s, l) => s + l.size, 0) || 1;
  return [...totals.entries()]
    .map(([name, l]) => ({ name, color: l.color, pct: (l.size / sum) * 100 }))
    .filter((l) => l.pct >= 0.5)
    .sort((a, b) => b.pct - a.pct)
    .slice(0, 6);
}

// ---------- svg helpers ----------

const esc = (s) =>
  String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const fmt = (n) => (n == null ? "—" : n.toLocaleString("en-US"));

function wrap(text, maxChars) {
  const lines = [];
  let line = "";
  for (const word of text.split(" ")) {
    if ((line + " " + word).trim().length > maxChars) { lines.push(line); line = word; }
    else line = (line + " " + word).trim();
  }
  if (line) lines.push(line);
  return lines;
}

function frame(width, height, body, title) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(title)}">
<title>${esc(title)}</title>
<style>
  text { font-family: ${FONT}; }
  .title { fill: ${C.primary}; font-size: 18px; font-weight: 700; }
  .label { fill: ${C.muted}; font-size: 14px; }
  .value { fill: ${C.text}; font-size: 14px; font-weight: 700; }
  .big { fill: ${C.text}; font-size: 28px; font-weight: 800; }
  .small { fill: ${C.muted}; font-size: 12px; }
  .fade { opacity: 0; animation: fade .6s ease-out forwards; }
  .grow { animation: grow 1.2s ease-out forwards; }
  @keyframes fade { to { opacity: 1; } }
  @keyframes grow { from { stroke-dashoffset: var(--len); } }
  @media (prefers-reduced-motion: reduce) { .fade { animation: none; opacity: 1; } .grow { animation: none; } }
</style>
<defs>
  <linearGradient id="accent" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0%" stop-color="${C.primary}"/><stop offset="100%" stop-color="${C.glow}"/>
  </linearGradient>
</defs>
<rect x="0.5" y="0.5" rx="12" width="${width - 1}" height="${height - 1}" fill="${C.bg}" stroke="${C.border}"/>
${body}
</svg>
`;
}

function ring(cx, cy, r, ratio, inner) {
  const len = 2 * Math.PI * r;
  return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${C.border}" stroke-width="7"/>
<circle class="grow" style="--len:${len.toFixed(1)}" cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="url(#accent)" stroke-width="7" stroke-linecap="round"
  stroke-dasharray="${len.toFixed(1)}" stroke-dashoffset="${(len * (1 - ratio)).toFixed(1)}" transform="rotate(-90 ${cx} ${cy})"/>
${inner}`;
}

// ---------- cards ----------

function statsCard({ stats, prs, repos, stars, npm }) {
  const rows = [
    ["Total contributions", fmt(stats.total)],
    ["Contributions (last 12 months)", fmt(stats.lastYear)],
    ["Pull requests", fmt(prs)],
    ["Public repositories", fmt(repos)],
    ["Stars earned", fmt(stars)],
    [`npm downloads · ${NPM_PACKAGE}`, fmt(npm)],
  ];
  const body = rows
    .map(([label, value], i) => {
      const y = 70 + i * 24;
      return `<g class="fade" style="animation-delay:${150 + i * 120}ms">
  <circle cx="30" cy="${y - 5}" r="3.5" fill="${C.primary}"/>
  <text x="44" y="${y}" class="label">${esc(label)}</text>
  <text x="310" y="${y}" class="value" text-anchor="end">${esc(value)}</text>
</g>`;
    })
    .join("\n");
  const r = ring(400, 112, 48, 1, `<text x="400" y="118" class="big" text-anchor="middle">${fmt(stats.total)}</text>
<text x="400" y="182" class="small" text-anchor="middle">contributions</text>`);
  return frame(480, 220, `<text x="25" y="36" class="title">GitHub Activity</text>\n${body}\n${r}`, "GitHub activity of Eldo-Moréo GBOHOUILI");
}

function languagesCard(langs) {
  let x = 25;
  const barWidth = 430;
  const segments = langs
    .map((l) => {
      const w = (l.pct / 100) * barWidth;
      const s = `<rect x="${x.toFixed(1)}" y="56" width="${Math.max(w, 2).toFixed(1)}" height="10" fill="${l.color}"/>`;
      x += w;
      return s;
    })
    .join("");
  const legend = langs
    .map((l, i) => {
      const col = i % 2, row = Math.floor(i / 2);
      const lx = 25 + col * 220, ly = 100 + row * 28;
      return `<g class="fade" style="animation-delay:${150 + i * 100}ms">
  <circle cx="${lx + 5}" cy="${ly - 5}" r="5" fill="${l.color}"/>
  <text x="${lx + 18}" y="${ly}" class="label" style="fill:${C.text}">${esc(l.name)}</text>
  <text x="${lx + 200}" y="${ly}" class="small" text-anchor="end">${l.pct.toFixed(1)}%</text>
</g>`;
    })
    .join("\n");
  const body = `<text x="25" y="36" class="title">Most Used Languages</text>
<clipPath id="bar"><rect x="25" y="56" width="${barWidth}" height="10" rx="5"/></clipPath>
<g clip-path="url(#bar)">${segments}</g>
${legend}`;
  return frame(480, 220, body, "Most used languages");
}

function streakCard(stats, since) {
  const col = (x, value, label, sub, delay) => `<g class="fade" style="animation-delay:${delay}ms">
  <text x="${x}" y="82" class="big" text-anchor="middle">${esc(value)}</text>
  <text x="${x}" y="112" class="value" text-anchor="middle" style="fill:${C.primary}">${esc(label)}</text>
  <text x="${x}" y="134" class="small" text-anchor="middle">${esc(sub)}</text>
</g>`;
  const ratio = stats.longest ? Math.min(stats.current / stats.longest, 1) : 0;
  const center = ring(490, 80, 46, ratio, `<g class="fade" style="animation-delay:300ms">
  <text x="490" y="90" class="big" text-anchor="middle">${stats.current}</text>
</g>
<text x="490" y="152" class="value" text-anchor="middle" style="fill:${C.primary}">Current streak</text>`);
  const body = `${col(170, fmt(stats.total), "Total contributions", `since ${since}`, 150)}
<line x1="330" y1="35" x2="330" y2="140" stroke="${C.border}"/>
${center}
<line x1="650" y1="35" x2="650" y2="140" stroke="${C.border}"/>
${col(810, `${stats.longest} days`, "Longest streak", stats.longestEnd ? `ended ${stats.longestEnd}` : "", 450)}`;
  return frame(980, 175, body, "Contribution streak");
}

function projectCard(p, repo) {
  const lines = wrap(p.description, 62).slice(0, 3);
  const desc = lines
    .map((l, i) => `<text x="25" y="${70 + i * 19}" class="label" style="font-size:13px">${esc(l)}</text>`)
    .join("\n");
  let tx = 25;
  const tags = p.tags
    .map((t) => {
      const w = t.length * 6.8 + 18;
      const s = `<rect x="${tx}" y="140" width="${w}" height="22" rx="11" fill="${C.card}" stroke="${C.primary}" stroke-opacity=".45"/>
<text x="${tx + w / 2}" y="155" text-anchor="middle" style="fill:${C.glow};font-size:12px;font-weight:600">${esc(t)}</text>`;
      tx += w + 8;
      return s;
    })
    .join("\n");
  const lang = repo?.primaryLanguage;
  const meta = `<g class="fade" style="animation-delay:200ms">
  <text x="455" y="36" class="small" text-anchor="end">★ ${repo?.stargazerCount ?? 0}</text>
  ${lang ? `<text x="418" y="36" class="small" text-anchor="end">${esc(lang.name)}</text><circle cx="${418 - lang.name.length * 6.6 - 9}" cy="31" r="5" fill="${lang.color || C.muted}"/>` : ""}
</g>`;
  const body = `<path d="M25 24h10l3 4h12v12H25z" fill="none" stroke="${C.primary}" stroke-width="1.6" stroke-linejoin="round"/>
<text x="58" y="38" class="title" style="fill:${C.text}">${esc(p.title)}</text>
${meta}
<g class="fade" style="animation-delay:100ms">${desc}</g>
<g class="fade" style="animation-delay:350ms">${tags}</g>`;
  return frame(480, 180, body, p.title);
}

// ---------- main ----------

async function main() {
  if (!TOKEN) throw new Error("GH_TOKEN is required");
  await mkdir(OUT_DIR, { recursive: true });

  const profile = await fetchProfile();
  const [days, npm, repos] = await Promise.all([
    fetchContributionDays(profile.createdAt),
    fetchNpmDownloads(),
    Promise.all(PROJECTS.map((p) => fetchRepo(p.repo).catch(() => null))),
  ]);
  const stats = computeStreaks(days);
  const stars = profile.repositories.nodes.reduce((s, r) => s + r.stargazerCount, 0);
  const since = new Date(profile.createdAt).getFullYear();

  const files = {
    "stats.svg": statsCard({ stats, prs: profile.pullRequests.totalCount, repos: profile.repositories.totalCount, stars, npm }),
    "languages.svg": languagesCard(aggregateLanguages(profile.repositories.nodes)),
    "streak.svg": streakCard(stats, since),
  };
  PROJECTS.forEach((p, i) => (files[`project-${p.repo}.svg`] = projectCard(p, repos[i])));

  for (const [name, svg] of Object.entries(files)) await writeFile(join(OUT_DIR, name), svg);
  console.log(`Generated ${Object.keys(files).length} cards in ${OUT_DIR}/`, { ...stats, npm, stars });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
