(() => {
  "use strict";

  // The saved detector compares console.table rendering time to console.log.
  // Leave logging, page timers, and the player's normal network flow intact.
  console.table = () => {};

  // Register before the page's capture listener. Stop delivery to that listener
  // while preserving the browser's default action (opening DevTools).
  window.addEventListener("keydown", (event) => {
    const modifier = event.ctrlKey || event.metaKey;
    const inspectedShortcut = event.key === "F12" || event.code === "F12"
      || (modifier && (event.shiftKey || event.altKey)
        && ["KeyI", "KeyJ", "KeyC"].includes(event.code))
      || (modifier && event.code === "KeyU");

    if (inspectedShortcut) event.stopImmediatePropagation();
  }, true);
})();
