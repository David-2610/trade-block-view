chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (!sender.tab || sender.frameId !== 0 ||
      !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/(app(\/orderblock)?)?([?#].*)?$/.test(sender.url) ||
      !/^https:\/\/groww\.in\/charts\/stocks\/[a-z0-9-]+\?exchange=NSE$/.test(message.url)) {
    respond(false);
    return;
  }
  chrome.tabs.create({
    url: message.url,
    windowId: sender.tab.windowId,
    active: false,
  }).then(() => respond(true), () => respond(false));
  return true;
});
