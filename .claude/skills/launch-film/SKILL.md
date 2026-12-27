---
name: launch-film
description: Make a Cloudy Cloud launch film or a still from one. Every film is one shot of the desk above the clouds, from sunset to morning, drawn by code, 20 seconds for a feature or 43 for the whole product. Use when asked for a launch video, film, clip, teaser or social image for a Cloudy Cloud feature.
metadata:
  internal: true
---

# Launch films: one desk, one sky

Every film is the same place and the same story. Someone asks for work at sunset. Night falls, and each cloud agent is a
light under the clouds. In the morning the work comes back as branches. Only the words, the number of lights and the
branches change. People should know it is Cloudy Cloud before they read a word.

Read `brand-voice` first. Open `docs/brand/index.html` in a browser to play the film and see its frames.

## The five beats, 20 seconds

| Seconds | Picture | Words |
|---|---|---|
| 0-3 | Sunset, the whole view, still | The feature's name, alone. Then one line on what it gives you |
| 3-7 | The camera moves in on the laptop | The request being typed, exactly as a user would type it |
| 7-13 | Night falls. One light comes on for each agent | One result |
| 13-17 | Morning. Every light returns to the laptop | Real branch names, and how many came back |
| 17-20 | The whole view again | The headline, the command, the address |

## The long film, 43 seconds

Use this one to explain the whole product. It opens on the problem instead of the desk. The code is in
`docs/brand/long-film/`.

| Seconds | Picture | Words |
|---|---|---|
| 0-5 | Inside the laptop, already at work in the first frame. More agents pile in, with the errors people really get, the memory bar fills, the film slows and freezes | "Coding agents run on your laptop." "Every one slows it down." "Your laptop is full." |
| 5-8 | Dark and quiet. The request is typed | The request |
| 8-17 | The camera comes out of the screen to the desk. The windows fly out over the clouds, and night falls | "Every agent gets its own computer." |
| 17-23 | Over the clouds. One light and one window for each agent | What the user gets, one line at a time |
| 23-29 | The camera rises. Twelve lights, then a hundred, then thousands, out to the horizon | "Start a dozen." "Start a hundred." "Start thousands." |
| 29-35 | All the lights return to the laptop | Real branches, in a list that fades out so it reads as part of a longer one |
| 35-43 | Morning | The headline, the command, the name, the address |

**The problem is on screen in the first second and clear by the fifth.** No slow build.

It has twelve windows, and `MANY` in `film.js` holds the other lights. The clock in the code starts at 7 (`START`), so
second 0 of the film is 7 there and in `sound.py`. To change the words or the run, edit `data.js` (the run, twelve entries), `ASK` and
`words()` in `film.js`. For another number of windows, also change the window and light positions there and the bells in
`sound.py`. Then, in a folder that also holds the site's four hero
pictures, `playwright-core`, the cut-out desk pictures and the sky clips as numbered frames (the owner has these, they
are too large for git):

1. `./sheet.sh wide .5 2,11,18,29,40,47 3x2` makes a sheet of stills. Look at it before you render.
2. `node shoot.mjs film wide 1 60 3 wide-silent.mp4` renders the picture. Use `phone` for the tall one.
3. `python3 sound.py music.mp3 mix.wav`, then `./mux.sh wide mix.wav` adds the sound.

Say things in the order they happen: the request, the agents at work, the result.

## Rules

- **One shot.** The camera moves in and out, and never cuts to another place. No zooms on the beat, no shaking.
- **One line on screen at a time,** still for at least two seconds (less only in the opening and the counting of the long film), in the sky and clear of the laptop.
- **One light is one agent.** Show the number the words name. A count from a real run is an example, so never let it look
  like the limit: do not say "twelve" alone. Cloudy Cloud runs thousands.
- **Real only.** The request and the branches come from a run you did for this film. Night means the agents are working:
  do not write how long it took unless you measured it. The laptop errors in the long film are typical ones, written for
  it, so never call them a recording.
- **No people, no voice-over, no logos of other companies.** Coding agents may be named in small text.
- **Sound is quiet:** a warm held chord, one soft bell as each light comes on, air. It must also work with sound off.
- **Two shapes from the same code:** 1920x1080 and 1080x1920.

## Make one

1. Pick a feature that is published, and write one sentence: "You can now ...".
2. Do the real run. Keep the request, the number of agents and the branch names.
3. Edit `FILM` at the top of `docs/brand/film.js`. The timing and camera stay as they are.
4. Do the three checks in `brand-voice` on the words.
5. Show the owner the page. Export and post only after a yes.

The pictures are the site's own: `site/hero*.jpg`. The day and night versions line up exactly. If one is replaced,
replace its pair, and set the laptop's position in `SHAPES`.
