(() => {
  "use strict";
  const form = document.getElementById("redeemForm");
  const input = document.getElementById("passcode");

  input.addEventListener("input", () => {
    input.value = input.value.toUpperCase().replace(/[^A-Z0-9-]/g, "");
  });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    // The authenticated redemption endpoint is not deployed yet.
  });
})();
