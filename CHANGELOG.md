# Changelog

The module got its own repository at version 1.2.1; the entries before it are summaries.

## 1.3.0

- Closed doors are routed around after a reload, a scene or level switch, or another GM's scan. The options each level
  was scanned with are kept with the scene, and the map is scanned again the same way when it is needed: once a scene
  with running patrols is open and the browser has a moment, when a door closes, or when a patrol needs a route (no
  more freeze on the first sighting).
- *Pause the game on a sighting* now really holds everything: while the game is paused, patrolling NPCs stop where
  they are and nobody reacts or sets off. The NPC that was spotted turns to look, and its chase starts when the game
  resumes. NPCs you paused yourself stay paused.
- Scenes with levels: each level has its own scan, patrols are handled with the map of their own level, and switching
  levels no longer interrupts chases and walks back.
- Chases are much lighter: each NPC keeps two walk animations and rewrites the one it isn't walking, so a re-route is
  one scene update and one token update (it was six). The planner no longer redraws for every step of a chase, and
  never redraws under an open dropdown.
- Walls and doors changing re-route patrols faster: wall crossings are worked out once per change, rooms only when
  something needs them, and a patrol is no longer checked on every change after its door opens again.
- The hint brushes have a guide (what each click, drag and right-click does, with Scan again, Undo, Clear hints and
  Planner buttons), show the stroke while you drag it, keep the map overlay on while in use (closing the planner no
  longer hides it, putting the brush away does), and quick clicks in a row are one undo step.
- Removing a patrol (or undoing its generation) ends its NPCs' chases and walks back and deletes their walks; a walk
  being set up when its patrol is stopped never starts.
- Combat on a scene without patrols no longer writes to the scene.
- Less memory: a scan keeps the floor mask, not the captured map; the map overlay's textures go with the canvas.
- Uses the hub's seeded randomness. Needs Kostis's Flying Paths 1.4.0 and Kostis's Actual Animator 1.6.0.

## 1.2.1

- A player's particles (Kostis's Particle Effects) are no longer taken for intruders.

## 1.2.0

- Combat pauses patrols, patrols remember whether they are running, closed doors re-route them, and scenes with
  levels are supported.
