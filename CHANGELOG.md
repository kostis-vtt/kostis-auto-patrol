# Changelog

The module got its own repository at version 1.2.1; the entries before it are summaries.

## 1.3.1

- The guide: this module's chapter of the family's searchable in-game guide (Kostis's Flying Paths 1.4.1 and later),
  with 16 sections: your first patrol, the planner, scanning the map, hint brushes, walls, generating patrols, how
  fast NPCs walk, keeping watch, doors and re-routing, several scenes, levels and GMs, combat and pausing, undo,
  settings, the other modules, troubleshooting and the macro API. Pages are in `manual/en/` (a translation adds
  `manual/<lang>/`), and their titles come from the language file.
- The planner has a *Guide* button next to *Undo*: it opens the guide at the section for the tab in front. The ? in
  the hint brushes' guide opens the section on hint brushes.

## 1.3.0

- Patrols keep watch on every scene a player is viewing, not only the one the active GM is viewing: NPCs there
  notice player characters, chase, raise the alarm, turn to look, are routed around closed doors and walk back to
  their routes. A scan keeps the floor it found with the scene (a big one in a file in the hub's storage), so routes
  work there without its map on the canvas; sight there is tested against the scene's walls (doors, levels, one-way
  walls, windows). A scene never scanned, or whose map changed since, still has its patrols walked and watched (an
  NPC stops and stares instead of chasing, and walks back along its own route); the planner's Behaviour tab names
  those scenes, and opening each once is enough. Nothing is kept in memory for scenes nobody is on, and walks left
  there are tidied up when someone is back.
- Every text of the planner, the launcher, the routines and reactions, the materials a scan found and the remove
  dialog comes from the language file, ready to be translated.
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
- Pausing and resuming quickly no longer leaves NPCs frozen, NPCs held at the same moment are all let go, and NPCs
  held for a pause are let go once on load (it happened twice).
- With several GMs: another GM's Start, Stop and Remove are carried out by the active GM, who looks after patrol NPCs
  (they could be left walking a route nobody watched). When the active GM leaves, the next one takes over. An NPC
  sent home while it is busy goes as soon as it is free.
- NPCs on a level you aren't viewing see with that level's walls, at their own elevation, and a scan uses the walls of
  the level it started on. The scans of levels where NPCs are chasing or walking back are kept in memory, and so are
  the floors of scenes players are on.
- Speed is read from dnd5e, pf2e and the usual fields of other systems, and measured on the scene's grid (its
  distance and units: 1.5 m squares, 10 ft squares).
- An NPC watching someone turns at most once a second, by 15° or more (it could send several token updates a second).
- Navigation is rebuilt only when a wall change affects movement; the particle module's walls rebuild it at most once
  a second. Route searches reuse their memory, and chases search a smaller area.
- Patrol changes no longer redraw the Scenes sidebar on every client.
- The planner: players aren't offered it; it closes while you paint hints (the brush's *Planner* button opens it
  again as it was); automatic scans and other GMs' scans no longer reset its scan sliders; rooms are only worked out
  for the Map tab; each NPC has a *Show on the map* button; *Squads within* is now *Group NPCs closer than
  (squares)*; it says which scenes are watched; it stays dark with Foundry's light theme, and its icon-only buttons
  have labels for screen readers.
- Maps hosted on another website (CDN, S3, The Forge): when the image can't be read, it is loaded again asking for
  permission (CORS); if that fails too, the message says why and what to do.
- Less memory: a scan keeps the floor mask, not the captured map; the map overlay's textures go with the canvas.
- Uses the hub's seeded randomness. Needs Kostis's Flying Paths 1.4.0 and Kostis's Actual Animator 1.6.0.

## 1.2.1

- A player's particles (Kostis's Particle Effects) are no longer taken for intruders.

## 1.2.0

- Combat pauses patrols, patrols remember whether they are running, closed doors re-route them, and scenes with
  levels are supported.
