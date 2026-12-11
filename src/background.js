// Toolbar icon: toggle the panel on an ebilet tab, or open ebilet.
chrome.action.onClicked.addListener(async (tab) => {
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'toggle' });
  } catch {
    chrome.tabs.create({ url: 'https://ebilet.tcddtasimacilik.gov.tr/' });
  }
});
