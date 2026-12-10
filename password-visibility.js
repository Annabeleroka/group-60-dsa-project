(() => {
  const style = document.createElement("style");
  style.textContent = `
    .password-visibility-field{display:flex!important;align-items:center;gap:8px;width:100%}
    .password-visibility-field input{flex:1 1 auto!important;width:auto!important;min-width:0!important}
    .password-visibility-toggle{flex:0 0 auto!important;width:auto!important;margin:0!important;padding:8px 12px!important;border:1px solid currentColor!important;border-radius:999px!important;background:transparent!important;color:inherit!important;font:inherit!important;font-weight:700!important;cursor:pointer}
    .password-visibility-toggle:focus-visible{outline:3px solid currentColor;outline-offset:2px}
  `;
  document.head.append(style);

  document.querySelectorAll('input[type="password"]').forEach((input, index) => {
    const label = input.labels?.[0]?.textContent?.trim().replace(/\s+/g, " ") || "password";
    if (!input.id) input.id = `password-visibility-${index + 1}`;

    const field = document.createElement("span");
    field.className = "password-visibility-field";
    input.parentNode.insertBefore(field, input);
    field.append(input);

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "password-visibility-toggle";
    toggle.textContent = "Show";
    toggle.setAttribute("aria-controls", input.id);
    toggle.setAttribute("aria-pressed", "false");
    toggle.setAttribute("aria-label", `Show ${label}`);
    toggle.addEventListener("click", () => {
      const showing = input.type === "password";
      input.type = showing ? "text" : "password";
      toggle.textContent = showing ? "Hide" : "Show";
      toggle.setAttribute("aria-pressed", String(showing));
      toggle.setAttribute("aria-label", `${showing ? "Hide" : "Show"} ${label}`);
      input.focus();
    });
    field.append(toggle);
  });
})();
