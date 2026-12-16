# Bell A11y Tester - Team Distribution Guide

Welcome! This document explains how to get the Bell A11y Tester tool on your computer and start using it.

## 🎯 What is the Bell A11y Tester?

The Bell A11y Tester is an accessibility testing tool that helps QA and developers find and fix accessibility issues in websites. It includes:

- **Chrome Extension** - Test any website while browsing
- **Command Line Tool** - Automate accessibility testing in your CI/CD pipeline
- **NVDA Integration** - Run automated screen reader tests
- **Detailed Reports** - Interactive reports with verdicts and fixes

---

## 📥 Getting Started (Choose One)

### Option A: Chrome Extension (Easiest - Recommended)

**Best for**: QA testers and developers who want to test websites quickly

**Time**: 5 minutes

👉 [Read the Chrome Extension Installation Guide](./TEAM-INSTALLATION.md#installation-chrome-extension)

### Option B: Command Line Tool

**Best for**: Developers and CI/CD automation

**Time**: 2 minutes

👉 [Read the CLI Installation Guide](./TEAM-INSTALLATION.md#installation-command-line-tool)

### Option C: Both

You can use both! The extension for quick manual testing, and the CLI for automated testing.

---

## 📍 Where to Download

**Chrome Extension**:
1. Go to [GitHub Releases](https://github.com/bell-canada/bell-a11y-tester/releases)
2. Download `bell-a11y-extension.zip` from the latest release
3. Extract and load into Chrome

**Command Line Tool**:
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

---

## ⚙️ System Requirements

### For Chrome Extension
- Google Chrome, Brave, Edge, or any Chromium-based browser
- Windows, Mac, or Linux
- 50 MB free disk space

### For NVDA Screen Reader Tests (Optional)
- NVDA 2024+ (free, download from [nvaccess.org](https://www.nvaccess.org/))
- Windows only
- Uses native messaging (requires setup)

### For Command Line Tool
- Node.js 20+ ([Download here](https://nodejs.org/))
- macOS, Linux, or Windows
- npm (comes with Node.js)

---

## 🆘 Need Help?

### Common Issues

**Chrome Extension won't load?**
→ Make sure you extracted the ZIP file and it contains `manifest.json`

**Tests failing with "helper not found"?**
→ Ask your team lead for setup help (requires native messaging configuration)

**npm install fails?**
→ Check your internet connection and that Node.js is installed

### Get Help

1. Check [TEAM-INSTALLATION.md](./TEAM-INSTALLATION.md#troubleshooting) for answers
2. Ask your team's QA lead or accessibility champion
3. Report issues on [GitHub Issues](https://github.com/bell-canada/bell-a11y-tester/issues)

---

## 📦 Staying Up to Date

### Chrome Extension
When a new version is released:
1. Download the latest `bell-a11y-extension.zip`
2. Extract to a new folder
3. Remove old version from Chrome
4. Load the new version

### Command Line Tool
```bash
npm install -g @bell-a11y/cli@latest
```

---

## 💡 Tips

✅ **Keyboard Only Mode** - For faster tests without NVDA, check "Keyboard only" in the extension

✅ **Custom Scope** - Test just one component with CSS selectors instead of the whole page

✅ **Test as Component** - Skip full-page rules when testing isolated components

✅ **Save Reports** - Export reports as JSON to share with the team and track fixes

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
