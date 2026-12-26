---
name: launch-film
description: Make a Cloudy Cloud launch film or a still from one. Every film is one shot of the desk above the clouds, from sunset to morning, drawn by code. Use when asked for a launch video, film, clip, teaser or social image for a Cloudy Cloud feature.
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

## Rules

- **One shot.** The camera moves in and out. No cuts, no zooms on the beat, no shaking.
- **One line on screen at a time,** still for at least two seconds, in the sky and clear of the laptop.
- **One light is one agent.** Show the number that really ran.
- **Real only.** The request and the branches come from a run you did for this film. Night means the agents are working:
  do not write how long it took unless you measured it.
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
