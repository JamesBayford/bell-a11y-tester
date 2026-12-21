// Auto-updater for Bell A11y Tester Extension
// Checks GitHub for new versions and notifies the user

const REPO = "JamesBayford/bell-a11y-tester";
const RELEASES_URL = `https://api.github.com/repos/${REPO}/releases/latest`;
const GITHUB_RELEASES_PAGE = `https://github.com/${REPO}/releases`;

// Check for updates on extension load and periodically
async function checkForUpdates() {
  try {
    // Get current version from manifest
    const manifest = chrome.runtime.getManifest();
    const currentVersion = manifest.version;

    // Fetch latest release from GitHub
    const response = await fetch(RELEASES_URL);
    if (!response.ok) {
      console.log("Could not check for updates (GitHub API issue)");
      return;
    }

    const latestRelease = await response.json();
    const latestVersion = latestRelease.tag_name.replace(/^v/, "");

    // Compare versions
    if (isNewerVersion(latestVersion, currentVersion)) {
      // Store update available flag
      await chrome.storage.local.set({
        updateAvailable: {
          newVersion: latestVersion,
          url: latestRelease.html_url,
          downloadUrl: GITHUB_RELEASES_PAGE,
          timestamp: Date.now(),
        },
      });

      // Show notification to user
      chrome.notifications.create({
        type: "basic",
        iconUrl: "/images/icon-128.png",
        title: "Bell A11y Tester Update Available",
        message: `Version ${latestVersion} is available. Click to download.`,
      });
    }
  } catch (error) {
    console.log("Update check failed:", error.message);
  }
}

// Compare semantic versions (e.g., "0.8.0" vs "0.7.1")
function isNewerVersion(latest, current) {
  const latestParts = latest.split(".").map(Number);
  const currentParts = current.split(".").map(Number);

  for (let i = 0; i < 3; i++) {
    const l = latestParts[i] || 0;
    const c = currentParts[i] || 0;
    if (l > c) return true;
    if (l < c) return false;
  }
  return false;
}

// Listen for notification clicks
chrome.notifications.onClicked.addListener((notificationId) => {
  chrome.storage.local.get("updateAvailable", ({ updateAvailable }) => {
    if (updateAvailable) {
      chrome.tabs.create({ url: updateAvailable.downloadUrl });
      chrome.notifications.clear(notificationId);
    }
  });
});

// Check for updates on startup
checkForUpdates();

// Check for updates every 24 hours
chrome.alarms.create("checkUpdates", { periodInMinutes: 24 * 60 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "checkUpdates") {
    checkForUpdates();
  }
});

// Export for use in popup
globalThis.checkForUpdates = checkForUpdates;
globalThis.isNewerVersion = isNewerVersion;
