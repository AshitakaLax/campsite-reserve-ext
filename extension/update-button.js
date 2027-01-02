// Shared "Update to vX" button for the popup and the schedules page.
const button = document.getElementById('update');
async function show() {
  const { update } = await chrome.storage.local.get('update');
  button.hidden = !update;
  if (update) button.textContent = `Update to version ${update.version}`;
}
button.onclick = () => chrome.runtime.sendMessage({ type: 'update.open' });
chrome.storage.onChanged.addListener((changes) => { if (changes.update) show(); });
show();
