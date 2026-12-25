(() => {
  "use strict";
  const form = document.getElementById("redeemForm");
  const input = document.getElementById("passcode");
  const button = document.getElementById("redeemButton");

  input.addEventListener("input", () => {
    input.value = input.value.toUpperCase().replace(/[^A-Z0-9-]/g, "");
  });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const code = input.value.trim();
    if (!code) return;
    // Redemption is intentionally disabled until the authenticated
    // signaling endpoint is deployed. Never pretend a code was accepted.
    button.disabled = true;
    button.textContent = "Unavailable";
    window.setTimeout(() => {
      button.disabled = false;
      button.textContent = "Redeem";
    }, 1400);
  });
})();
