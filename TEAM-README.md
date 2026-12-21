# Bell A11y Tester - Team Guide

The Bell A11y Tester checks web pages for accessibility problems, including real screen reader (NVDA) testing,
and produces a report with verdicts and suggested fixes.

---

## Get started

👉 **[EASY-SETUP.md](./EASY-SETUP.md)** - the full step-by-step guide.

In short:
1. Download **bell-a11y-setup.cmd** from the [latest release](https://github.com/JamesBayford/bell-a11y-tester/releases/latest).
2. Double-click it and wait for **Setup complete**.
3. First time only: add the extension in Chrome (the setup window shows you how).

Setup installs everything the tool needs - Node.js if missing, the helper, the NVDA copy used for testing,
and the test browser. No admin rights needed.

---

## First test

1. Open any page in Chrome.
2. Click the **Bell A11y Tester** button in the toolbar.
3. Click **Test this page**, and leave the mouse and keyboard alone while NVDA runs.
4. The report opens when it's done.

---

## Staying up to date

Chrome shows a **"Bell A11y Tester Update Available"** notification when a new version is published.
Run **bell-a11y-setup.cmd** again, then close and reopen Chrome. Your reports are kept.

---

## Requirements

- Windows 10 or 11
- Google Chrome
- Internet access during setup
- About 1 GB of disk space (mostly the test browser and NVDA)

---

## Need help?

See the troubleshooting section in [EASY-SETUP.md](./EASY-SETUP.md#if-something-goes-wrong), or contact James.
