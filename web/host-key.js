// The host key arrives in the URL fragment. Move it to this tab's storage so it
// survives a refresh but never shows in the address bar or a screen recording.
if (location.hash.length > 1) {
  sessionStorage.setItem("hostKey", location.hash.slice(1));
  history.replaceState(null, "", location.pathname);
}

export const hostKey = sessionStorage.getItem("hostKey") ?? "";

export const hostAction = (name) =>
  fetch(`/api/${name}`, { method: "POST", headers: { Authorization: `Bearer ${hostKey}` } });
