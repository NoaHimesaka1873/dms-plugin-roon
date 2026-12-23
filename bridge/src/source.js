"use strict";

// Which of the two sources the plugin shows: "roon" (the Core, through Roon's extension API) or "arc"
// (Loom ARC's daemon on this machine).
//
// choice    what the user picked with the toggle: "roon", "arc" or "" (never picked)
// roon, arc whether each can be used right now
// roonGone  Roon has been away for a while. Until then the Core may just be starting up or reconnecting,
//           and the plugin must not jump to ARC and back.
function pickSource({ choice = "", roon = false, arc = false, roonGone = false }) {
  const want = choice === "arc" ? "arc" : "roon";
  if (roon === arc) return want;
  if (want === "arc") return arc ? "arc" : "roon";
  return roon || !roonGone ? "roon" : "arc";
}

module.exports = { pickSource };
