(() => {
  const style = document.createElement("style");
  style.textContent = `
    .password-visibility-field{display:flex!important;align-items:center;gap:8px;width:100%}
    .password-visibility-field input{flex:1 1 auto!important;width:auto!important;min-width:0!important}
    .password-visibility-toggle{display:grid!important;place-items:center;flex:0 0 44px!important;width:44px!important;height:44px!important;margin:0!important;padding:9px!important;border:1px solid currentColor!important;border-radius:50%!important;background:transparent!important;color:inherit!important;cursor:pointer}
    .password-visibility-toggle svg{display:block;width:22px;height:22px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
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
    const eye = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>';
    const eyeOff = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m3 3 18 18"/><path d="M10.6 10.6a2 2 0 0 0 2.8 2.8"/><path d="M9.9 5.2A11.7 11.7 0 0 1 12 5c6.4 0 10 7 10 7a15.5 15.5 0 0 1-3.1 4.1"/><path d="M6.6 6.6C3.7 8.3 2 12 2 12s3.6 7 10 7a11 11 0 0 0 4.2-.8"/></svg>';
    toggle.innerHTML = eye;
    toggle.setAttribute("aria-controls", input.id);
    toggle.setAttribute("aria-pressed", "false");
    toggle.setAttribute("aria-label", `Show ${label}`);
    toggle.addEventListener("click", () => {
      const showing = input.type === "password";
      input.type = showing ? "text" : "password";
      toggle.innerHTML = showing ? eyeOff : eye;
      toggle.setAttribute("aria-pressed", String(showing));
      toggle.setAttribute("aria-label", `${showing ? "Hide" : "Show"} ${label}`);
      input.focus();
    });
    field.append(toggle);
  });
})();
