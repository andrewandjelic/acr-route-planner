#!/usr/bin/env node
// Git "clean" filter for routes/*.gpx: drops the <author> block (the rider's
// name and Strava profile link) from what gets committed. The files on disk
// keep it; the planner never reads it.
//
// Set up once per clone that commits routes:
//   git config filter.gpx-public.clean "node tools/gpx-public.js"
//   git config filter.gpx-public.required true
let s = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => { s += d; });
process.stdin.on('end', () => {
  process.stdout.write(s.replace(/[ \t]*<author>[\s\S]*?<\/author>[ \t]*\r?\n?/g, ''));
});
