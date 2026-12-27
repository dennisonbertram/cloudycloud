// The launch film, drawn by code: draw(ctx, w, h, t) paints the moment t (seconds) at any size. How it works and what
// may change: .claude/skills/launch-film/SKILL.md. Change FILM for a new launch, and nothing else.
const FILM = {
  title: 'Cloud agents.',
  promise: 'One computer each.',
  request: 'Find the missing tests. One cloud agent per file.',
  result: ['Your laptop stays free.', 'Tests and builds run in the cloud.'],
  agents: 12,
  branches: ['cloudy-cloud/19b60310', 'cloudy-cloud/6b9cb403', 'cloudy-cloud/66857c1b'], // shown; `agents` pushed one each
  back: 'Back on GitHub, as branches.',
  headline: ['Keep your coding agent.', 'Give it a cloud fleet.'],
  command: 'npx -y cloudycloud setup',
  address: 'Bring your own cloud account  ·  cloudycloud.tech',
};
const LENGTH = 20;
// Where the laptop's screen is in the picture, and the band of clouds the lights may use (all 0 to 1).
const SHAPES = {
  wide: { day: 'hero.jpg', night: 'hero-night.jpg', laptop: [.489, .632], clouds: [.59, .75], zoom: 1.75, rise: .13 },
  phone: { day: 'hero-mobile.jpg', night: 'hero-mobile-night.jpg', laptop: [.473, .596], clouds: [.572, .668], zoom: 1.7, rise: .1 },
};
const clamp = (x) => Math.min(1, Math.max(0, x));
const ease = (t, from, to) => { const x = clamp((t - from) / (to - from)); return x * x * (3 - 2 * x); };
const during = (t, from, to, fade = .5) => ease(t, from, from + fade) * (1 - ease(t, to - fade, to));
const lerp = (a, b, p) => a + (b - a) * p;
const spread = (i, k) => { const x = Math.sin(i * 127.1 + k * 311.7) * 43758.5453; return x - Math.floor(x); };

for (const s of Object.values(SHAPES)) for (const k of ['day', 'night']) { const im = new Image(); im.src = `../../site/${s[k]}`; s[k] = im; }
const FONTS = ['500 40px "Inter Tight"', '600 40px "Inter Tight"', '400 40px "JetBrains Mono"'];
const ready = Promise.all([...Object.values(SHAPES).flatMap((s) => [s.day.decode(), s.night.decode()]), ...FONTS.map((f) => document.fonts.load(f))]);

function draw(c, w, h, t) {
  const phone = h > w, s = phone ? SHAPES.phone : SHAPES.wide, U = phone ? w / 1080 : w / 1920;
  const near = ease(t, 2.4, 5) * (1 - ease(t, 6.8, 9.5)), back = ease(t, 12.6, 14.2) * (1 - ease(t, 16.2, 18));
  const night = ease(t, 6.8, 9) * (1 - ease(t, 12.6, 15)), zoom = 1.02 + t * .002 + (s.zoom - 1) * near + (s.zoom - 1) * .45 * back;
  // The picture covers the frame. The camera keeps the laptop on its line and never shows an edge.
  const cover = Math.max(w / s.day.width, h / s.day.height) * zoom, iw = s.day.width * cover, ih = s.day.height * cover, pull = clamp(near + back);
  const ox = Math.min(0, Math.max(w - iw, lerp((w - iw) / 2, w / 2 - s.laptop[0] * iw, pull)));
  const oy = Math.min(0, Math.max(h - ih, lerp((h - ih) / 2, h * .72 - s.laptop[1] * ih, pull)));
  const at = ([x, y]) => [ox + x * iw, oy + y * ih];
  c.save(); c.globalAlpha = 1; c.drawImage(s.day, ox, oy, iw, ih);
  if (night) { c.globalAlpha = night; c.drawImage(s.night, ox, oy, iw, ih); }
  c.globalAlpha = 1;
  const shade = c.createLinearGradient(0, 0, 0, h * .62); shade.addColorStop(0, `rgba(28,30,92,${.62 - night * .35})`); shade.addColorStop(1, 'rgba(40,36,110,0)');
  c.fillStyle = shade; c.fillRect(0, 0, w, h);

  // One light for each agent: on under the clouds, then home to the laptop.
  c.globalCompositeOperation = 'screen';
  const [lx, ly] = at(s.laptop), glow = (x, y, rx, ry, a, rgb) => {
    if (a <= .003) return; c.save(); c.translate(x, y); c.scale(1, ry / rx); const g = c.createRadialGradient(0, 0, 0, 0, 0, rx);
    g.addColorStop(0, `rgba(${rgb},${a})`); g.addColorStop(.35, `rgba(${rgb},${a * .38})`); g.addColorStop(1, `rgba(${rgb},0)`); c.fillStyle = g; c.fillRect(-rx, -rx, rx * 2, rx * 2); c.restore();
  };
  for (let i = 0; i < FILM.agents; i++) {
    const on = 7.6 + i * 3 / FILM.agents, lit = ease(t, on, on + .7), home = ease(t, 12.8 + i * 1.4 / FILM.agents, 14.2 + i * 1.4 / FILM.agents);
    if (!lit || home === 1) continue;
    // Left and right by turns, spread evenly, so none sits behind the desk.
    const n = Math.ceil(FILM.agents / 2), k = (Math.floor(i / 2) * 5 % n + .3 + spread(i, 1) * .4) / n, x = i % 2 ? lerp(.6, .97, k) : lerp(.03, .38, k), far = (i * 7 % FILM.agents + .5) / FILM.agents, y = lerp(s.clouds[0], s.clouds[1], far);
    const [px, py] = at([x, y]), depth = lerp(.4, 1.35, far), beat = .85 + .15 * Math.sin(t * 2.2 + i * 1.7), born = Math.exp(-Math.max(0, t - on - .4) * 1.6) * lit;
    const gx = lerp(px, lx, home), gy = lerp(py, ly, home) - Math.sin(home * Math.PI) * h * s.rise, R = (phone ? 210 : 230) * U * zoom * depth * (1 - home * .55);
    glow(gx, gy, R * (1 + born * .5), R * lerp(.42, .8, Math.min(1, home * 4)), lit * beat * .8, '255,160,84');
    glow(gx, gy, R * .17, R * .17, lit * .9, '255,222,170');
  }
  glow(lx, ly, 260 * U * zoom, 190 * U * zoom, .55 * ease(t, 13.6, 15.2) * (1 - ease(t, 16.6, 18)), '255,214,160');
  c.globalCompositeOperation = 'source-over';

  // Words. Each line has the sky to itself.
  const text = (str, x, y, px, a, font = '600', family = 'Inter Tight', colour = '#fff') => {
    if (a <= 0) return; c.globalAlpha = a; c.font = `${font} ${px}px "${family}", ${family === 'Inter Tight' ? 'Inter, sans-serif' : 'monospace'}`; c.letterSpacing = family === 'Inter Tight' ? `${-px * (px > 60 * U ? .025 : .005)}px` : '0px';
    c.shadowColor = 'rgba(24,22,84,.45)'; c.shadowBlur = px * .35; c.fillStyle = colour; c.fillText(str, x, y); c.shadowBlur = 0; c.globalAlpha = 1;
  };
  const line = (str, y, px, from, to, weight) => { const a = during(t, from, to); text(str, w / 2, h * y + (1 - ease(t, from, from + .7)) * 18 * U, px * U, a, weight); };
  const pill = (x, y, W, H, a) => { c.globalAlpha = a; c.fillStyle = 'rgba(16,17,52,.88)'; c.beginPath(); c.roundRect(x - W / 2, y - H / 2, W, H, H / 2.6); c.fill(); c.strokeStyle = 'rgba(255,255,255,.16)'; c.lineWidth = 1.5 * U; c.stroke(); c.globalAlpha = 1; };
  c.textAlign = 'center'; c.textBaseline = 'middle';
  const big = phone ? 128 : 150, mid = phone ? 64 : 84, mono = phone ? 34 : 38, sky = phone ? .25 : .24;
  line(FILM.title, sky, big, .15, 2.9); line(FILM.promise, sky + (phone ? .062 : .125), mid * .72, .9, 2.9, '500');

  const ask = during(t, 3.3, 7.3);
  if (ask) {
    const typed = FILM.request.slice(0, Math.floor(FILM.request.length * clamp((t - 3.7) / 2.4))), cw = mono * U * .6;
    const cut = phone ? FILM.request.lastIndexOf(' ', 24) + 1 : 0, rows = cut ? [typed.slice(0, cut), typed.slice(cut)] : [typed], widest = cut ? Math.max(cut, FILM.request.length - cut) : FILM.request.length;
    const W = (widest + 2) * cw + 88 * U, H = (rows.length * 1.5 + 1.3) * mono * U, y = h * (sky + .06); pill(w / 2, y, W, H, ask);
    c.textAlign = 'left'; const x = w / 2 - W / 2 + 44 * U, ry = (r) => y + (r - (rows.length - 1) / 2) * 1.5 * mono * U;
    text('›', x, ry(0), mono * U, ask, '400', 'JetBrains Mono', '#87ffff'); rows.forEach((r, i) => text(r, x + 2 * cw, ry(i), mono * U, ask, '400', 'JetBrains Mono'));
    const r = cut && typed.length > cut ? 1 : 0; if (t < 6.1 || t % .8 < .4) { c.globalAlpha = ask; c.fillStyle = '#87ffff'; c.fillRect(x + (2 + rows[r].length) * cw + 3 * U, ry(r) - mono * U * .6, cw * .85, mono * U * 1.2); c.globalAlpha = 1; }
    c.textAlign = 'center';
  }
  line(FILM.result[0], sky, mid, 7.7, 10.2); line(FILM.result[1], sky, mid, 10.2, 12.7);

  const show = during(t, 13.4, 17);
  if (show) {
    line(FILM.back, phone ? .19 : .15, mid * (phone ? .82 : 1), 13.1, 17);
    const step = mono * U * 1.75, top = h * (phone ? .26 : .27); c.textAlign = 'left'; const x = w / 2 - 11.5 * mono * U * .6;
    [...FILM.branches, `+ ${FILM.agents - FILM.branches.length} more`].forEach((b, i) => { const a = show * ease(t, 13.7 + i * .3, 14.2 + i * .3), more = i === FILM.branches.length; if (!more) text('✓', x, top + i * step, mono * U, a, '400', 'JetBrains Mono', '#87ffff'); text(b, x + 2 * mono * U * .6, top + i * step, mono * U, a, '400', 'JetBrains Mono', more ? 'rgba(255,255,255,.75)' : '#fff'); });
    c.textAlign = 'center';
  }
  const end = ease(t, 17.1, 17.8);
  if (end) {
    const px = (phone ? 86 : 108) * U, y = h * (phone ? .2 : .19), W = (FILM.command.length + 2) * mono * U * .6 + 80 * U, cy = h * (phone ? .36 : .455);
    FILM.headline.forEach((l, i) => text(l, w / 2, y + i * px * 1.12, px, end)); pill(w / 2, cy, W, mono * U * 2.3, end); c.textAlign = 'left';
    const x = w / 2 - W / 2 + 40 * U; text('$', x, cy, mono * U, end, '400', 'JetBrains Mono', '#9aa4ff'); text(FILM.command, x + 2 * mono * U * .6, cy, mono * U, end, '400', 'JetBrains Mono');
    c.textAlign = 'center'; text(FILM.address, w / 2, h * .93, 42 * U, end, '500');
  }
  c.restore();
}
