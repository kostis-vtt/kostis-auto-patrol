// This module's chapter of the family's guide (the hub's searchable manual). Its pages are plain HTML fragments in
// manual/<language>/<file>.html (English when a language has none); section titles are localization keys.

import {HUB_ID, MODULE_ID} from "./const.js";

/** The chapter's sections, in reading order. */
export const SECTIONS = [
  {id: "start", title: "KAP.Manual.Start", file: "start.html"},
  {id: "planner", title: "KAP.Manual.Planner", file: "planner.html"},
  {id: "scanning", title: "KAP.Manual.Scanning", file: "scanning.html"},
  {id: "hints", title: "KAP.Manual.Hints", file: "hints.html"},
  {id: "walls", title: "KAP.Manual.Walls", file: "walls.html"},
  {id: "patrols", title: "KAP.Manual.Patrols", file: "patrols.html"},
  {id: "speed", title: "KAP.Manual.Speed", file: "speed.html"},
  {id: "behaviour", title: "KAP.Manual.Behaviour", file: "behaviour.html"},
  {id: "doors", title: "KAP.Manual.Doors", file: "doors.html"},
  {id: "scenes", title: "KAP.Manual.Scenes", file: "scenes.html"},
  {id: "combat", title: "KAP.Manual.Combat", file: "combat.html"},
  {id: "undo", title: "KAP.Manual.Undo", file: "undo.html"},
  {id: "settings", title: "KAP.Manual.Settings", file: "settings.html"},
  {id: "family", title: "KAP.Manual.Family", file: "family.html"},
  {id: "trouble", title: "KAP.Manual.Trouble", file: "trouble.html"},
  {id: "api", title: "KAP.Manual.Api", file: "api.html"}
];

/** The chapter, as the hub's KFP.manual.register takes it. */
export const CHAPTER = {
  module: MODULE_ID,
  title: "KAP.Manual.Title",
  icon: "fa-solid fa-person-military-pointing",
  order: 30,
  sections: SECTIONS
};

/** The section each tab of the planner is explained in (its Guide button opens it). */
export const TAB_SECTIONS = {scan: "scanning", patrols: "patrols", behaviour: "behaviour"};

/** A place in this chapter, as the hub's tools take it (`manual`) and KFP.manual.open opens it. */
export const manualAt = section => ({module: MODULE_ID, section});

/** Is the hub's guide there (Kostis's Flying Paths 1.4.1 and later)? */
export function hasManual() {
  return typeof globalThis.game?.modules?.get?.(HUB_ID)?.api?.manual?.open === "function";
}

/** Open the guide at one of this chapter's sections. */
export function openManual(section) {
  const manual = globalThis.game?.modules?.get?.(HUB_ID)?.api?.manual;
  if ( typeof manual?.open !== "function" ) return null;
  return manual.open(section ? manualAt(section) : {module: MODULE_ID});
}
