# Bell A11y Tester - Easy Setup for Windows

One file installs everything. Running the same file again updates everything.

---

## Install (about 5-10 minutes the first time)

1. Go to **https://github.com/JamesBayford/bell-a11y-tester/releases/latest**
2. Under **Assets**, click **bell-a11y-setup.cmd** to download it.
3. Double-click the downloaded file.
   - If a blue **"Windows protected your PC"** box appears, click **More info**, then **Run anyway**.
   - If Chrome warns about the download, choose **Keep**.
4. A black window opens and shows progress. Leave it open until it says **Setup complete**.
5. **First time only** - add the extension to Chrome. The setup window shows these same steps:
   1. In Chrome, go to `chrome://extensions`
   2. Turn on **Developer mode** (switch at the top right).
   3. Click **Load unpacked**.
   4. Click in the folder address bar at the top, press **Ctrl+V**, press **Enter**, then click **Select Folder**.
      (Setup already copied the right folder location for you.)
   5. Click the puzzle-piece icon in Chrome's toolbar and pin **Bell A11y Tester**.

### What setup installs for you

No admin rights needed. Everything goes into your own user folder (`%LOCALAPPDATA%\BellA11yTester`).

- **Node.js** - only if you don't already have a recent version (a private copy just for this tool).
- **The helper** - the part that runs the tests on your computer, connected to Chrome.
- **NVDA for testing** - the tool runs its own copy of NVDA. It does not change or replace any NVDA you already use.
- **The test browser** - the tool opens pages in its own browser window while NVDA listens.
- **The extension files** - the Bell A11y Tester button for Chrome.

---

## Use it

1. Open the page you want to test in Chrome.
2. Click the **Bell A11y Tester** button in the toolbar.
3. Click **Test this page**.
4. Don't use the mouse or keyboard while the test runs - NVDA is listening to the page.
5. The report opens when it finishes.

Reports are saved in `%LOCALAPPDATA%\BellA11yTester\reports`.

---

## Updates

When a new version is out, Chrome shows a **"Bell A11y Tester Update Available"** notification.

1. Double-click **bell-a11y-setup.cmd** again (the same file - it always fetches the newest version).
   If you deleted it, download it again from the releases page.
2. When it says **Setup complete**, close **all** Chrome windows and open Chrome again.

Your reports and history are kept.

---

## If something goes wrong

**"The helper is not set up"** - run `bell-a11y-setup.cmd`, then close and reopen Chrome.

**"nvda.exe is already running"** - close your own NVDA first. The tool needs to start its own copy while it tests.

**Setup stopped with a red message** - run it again; most problems are network hiccups. If it keeps failing,
send a screenshot of the window to James.

**"Load unpacked" or "Developer mode" is missing or greyed out** - your Chrome is restricted by IT policy.
Contact James.

**Can't find the button** - click the puzzle-piece icon in Chrome's toolbar and pin **Bell A11y Tester**.
