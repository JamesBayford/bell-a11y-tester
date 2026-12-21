# Bell A11y Tester - Team Distribution Guide

Welcome! This document explains how to get the Bell A11y Tester tool on your computer and start using it.

## 🎯 What is the Bell A11y Tester?

The Bell A11y Tester is an accessibility testing tool that helps QA and developers find and fix accessibility issues in websites. It includes:

- **Chrome Extension** - Test any website while browsing
- **Command Line Tool** - Automate accessibility testing in your CI/CD pipeline
- **NVDA Integration** - Run automated screen reader tests
- **Detailed Reports** - Interactive reports with verdicts and fixes

---

## 📥 Getting Started

### ⭐ Easy Setup (Recommended - 5 Minutes Total)

**Best for**: Everyone - everything installs automatically!

👉 [Quick Start Guide: EASY-SETUP.md](./EASY-SETUP.md)

**Automatically installs:**
- ✅ Node.js (if you don't have it)
- ✅ NVDA screen reader (if you don't have it)
- ✅ Bell A11y Tester Helper
- ✅ Chrome integration

**How it works:**
1. Download `bell-a11y-complete-setup.ps1` from [GitHub Releases](https://github.com/JamesBayford/bell-a11y-tester/releases)
2. Right-click and select **"Run with PowerShell"**
3. Done! Everything is installed and ready to use

### Alternative: Manual Setup

If you prefer manual installation or for troubleshooting:

👉 [Read the Manual Installation Guide](./TEAM-INSTALLATION.md)

---

## 📍 Where to Download

**Complete Setup** (Recommended):
1. Go to [GitHub Releases](https://github.com/JamesBayford/bell-a11y-tester/releases)
2. Download `bell-a11y-complete-setup.ps1`
3. Run it - everything installs automatically!

**Chrome Extension Only** (if you already have Node.js and NVDA):
1. Go to [GitHub Releases](https://github.com/JamesBayford/bell-a11y-tester/releases)
2. Download `bell-a11y-extension.zip`
3. Extract and load into Chrome (see [TEAM-INSTALLATION.md](./TEAM-INSTALLATION.md))

**Command Line Tool** (for CI/CD):
```bash
npm install -g @bell-a11y/cli
```

---

## 🚀 First Test (Chrome Extension)

1. Open any website in Chrome
2. Click the **Bell A11y Tester** icon in your extensions
3. Click **"Test this page"**
4. Wait for results (a new window will open)
5. Review the report that appears

---

## 📚 Documentation

| Document | For | Purpose |
|----------|-----|---------|
| [TEAM-INSTALLATION.md](./TEAM-INSTALLATION.md) | Everyone | Detailed setup and usage instructions |
| [README.md](./README.md) | Developers | Project overview and architecture |
| [RELEASE-PROCESS.md](./RELEASE-PROCESS.md) | Maintainers | How to publish new versions |

## ⚙️ System Requirements

**The complete setup script automatically handles all of this!**

You just need:
- Windows 10 or later
- Administrator access (to install software)
- Internet connection (to download dependencies)

**That's it!** The installer will handle:
- ✅ Node.js 20+ (auto-installs if missing)
- ✅ NVDA 2024+ (auto-installs if missing)
- ✅ Chrome, Edge, Brave, or any Chromium browser
- ✅ 50 MB free disk space

---

## 🆘 Need Help?

### Common Issues

**Setup script won't run?**
→ Right-click the .ps1 file → Click "Run with PowerShell" → Click "Yes" if asked about permissions

**Permission denied error?**
→ Run PowerShell as Administrator (right-click → Run as Administrator) and try again

**Downloads are slow?**
→ The script will retry if downloads fail. Check your internet connection and try again.

**Installation failed partway through?**
→ Run the setup script again - it will detect what's already installed and continue

### Get Help

1. Check [EASY-SETUP.md](./EASY-SETUP.md) for quick answers
2. Check [TEAM-INSTALLATION.md](./TEAM-INSTALLATION.md#troubleshooting) for detailed troubleshooting
3. Ask your team's QA lead or accessibility champion
4. Report issues on [GitHub Issues](https://github.com/JamesBayford/bell-a11y-tester/issues)

---

## 📦 Staying Up to Date

### Automatic Updates

The Bell A11y Tester checks for new versions automatically and notifies you when updates are available. 

Just update when you see the notification!

### Manual Check

To check for updates:
1. Click the Bell A11y Tester extension icon
2. Click the info icon (ℹ️)
3. It will show your current version and check for updates

---

## 💡 Tips

✅ **NVDA is Included** - The setup automatically installs NVDA if you don't have it. This is the core feature of the tool.

✅ **Screen Reader Testing** - Open any website and use the tool to test with NVDA for real screen reader compatibility

✅ **Automated Tests** - Run accessibility tests without manual interaction

✅ **Save Reports** - Export reports to share with your team and track fixes over time

---

## 🎓 Learn More

- [WAI Accessibility Standards](https://www.w3.org/WAI/)
- [ARIA Best Practices](https://www.w3.org/WAI/ARIA/apg/)
- [Web Accessibility Checklist](https://www.w3.org/WAI/test-evaluate/preliminary/)

---

## 📝 Release Notes

**Current Version**: Check GitHub Releases for the latest updates

[View all releases →](https://github.com/bell-canada/bell-a11y-tester/releases)

---

## Feedback

Have feedback or found a bug?

→ [Create an issue on GitHub](https://github.com/bell-canada/bell-a11y-tester/issues/new)

---

**Happy testing!** 🎉

Questions? Ask your team lead or the accessibility champion.
