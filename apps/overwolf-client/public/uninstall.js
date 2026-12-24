// Overwolf starts this background page only during uninstall. Hand off to the
// user's browser once, without waiting for a response, retries or app data.
(function () {
  const utils = window.overwolf && window.overwolf.utils;
  if (
    window.surveyOpened ||
    !utils ||
    typeof utils.openUrlInDefaultBrowser !== 'function'
  )
    return;
  window.surveyOpened = true;
  try {
    utils.openUrlInDefaultBrowser(
      'https://docs.google.com/forms/d/e/1FAIpQLSfomJYek7Z_7JoXJFLdWmaBitlT4icOkuCAF9V83kUp02RWNQ/viewform',
    );
  } catch {
    // Uninstall continues even if the browser is unavailable.
  }
})();
