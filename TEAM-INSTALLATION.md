# Bell A11y Tester - Team Installation Guide

Welcome! This guide shows you how to install and use the Bell A11y Tester as part of your QA and development workflow.

## Quick Start

The Bell A11y Tester is available in two formats:

| Format | Best For | Installation |
|--------|----------|--------------|
| **Chrome Extension** | Testing websites while browsing | 5 minutes (manual) |
| **Command Line Tool** | Automated testing in CI/CD pipelines | 2 minutes (npm) |

---

## Installation: Chrome Extension

### Step 1: Download the Extension

1. Go to the [Bell A11y Tester GitHub Releases](https://github.com/bell-canada/bell-a11y-tester/releases)
2. Find the latest release (highest version number)
3. Download the `bell-a11y-extension.zip` file from the Assets section
4. Extract the ZIP file to a folder on your computer (e.g., `C:\Tools\bell-a11y-extension`)

### Step 2: Load Into Chrome

1. Open **Google Chrome** (or any Chromium-based browser)
2. Go to `chrome://extensions/` in the address bar
3. In the top right, toggle **"Developer mode"** ON
4. Click **"Load unpacked"**
5. Navigate to the extracted folder and select it
6. Click **"Select Folder"**

### Step 3: Verify Installation

✅ You should see "Bell A11y Tester" in your extensions list
✅ Click the extension icon in your Chrome toolbar to open it

---

## Usage: Chrome Extension

### Testing a Page

1. Navigate to any website you want to test
2. Click the **Bell A11y Tester** icon in your Chrome toolbar
3. Configure your test:
   - **Keyboard only**: Check if you want faster tests without NVDA
   - **Scan type**: Choose Full, Lite, or Custom checks
   - **Test as**: Auto, Component, or Full page
   - **Scope** (optional): Test only part of the page with a CSS selector
   - **Tester name**: Add your name for the report

4. Click **"Test this page"**
   - A new browser window will open
   - NVDA screen reader will start (unless "Keyboard only" is checked)
   - **Don't touch keyboard or mouse** until the test completes

### Reading Results

When the test finishes:
- A **report will automatically open** in a new tab
- Review all accessibility issues found
- Filter by severity (Critical, Serious, Moderate, Minor)
- Comment on issues and mark them as:
  - **Real**: Genuine accessibility problem
  - **False Positive**: Tool error, not an issue
  - **Needs Review**: Needs discussion
  - **Advisory**: Nice to have, not required

### Exporting Reports

- Reports are saved as JSON files in your documents
- Share them with your team
- Use them to track fixes across iterations

---

## Installation: Command Line Tool

### Prerequisites
- **Node.js 20 or higher** ([Download here](https://nodejs.org/))

### Install Globally

```bash
npm install -g @bell-a11y/cli
```

Or if using a private company registry:

```bash
npm install -g @bell-a11y/cli --registry https://your-company-registry-url
```

### Verify Installation

```bash
bell-a11y --version
```

---

## Usage: Command Line Tool

### Run a Quick Test

```bash
bell-a11y https://example.com
```

### Full Options

```bash
bell-a11y <url> [options]

Options:
  --headings              Test heading structure
  --axe                   Run axe accessibility checks
  --tab-order             Test keyboard tab order
  --scope <selector>      Test only part of the page
  --keyboard-only         Skip screen reader checks (faster)
  --output <path>         Save report to custom location
  --help                  Show all options
```

### Example: Full Accessibility Test

```bash
bell-a11y https://example.com --headings --axe --tab-order
```

### Example: Component Testing

```bash
bell-a11y http://localhost:6006 --scope ".component-preview" --keyboard-only
```

---

## Troubleshooting

### Chrome Extension Won't Load

**Problem**: "Failed to load extension"

**Solution**:
1. Make sure you extracted the ZIP file correctly
2. Check that the extracted folder contains `manifest.json`
3. Try removing and reloading the extension
4. Restart Chrome

### Extension Reports an Error About "Helper"

**Problem**: "The helper is not set up"

**Solution**:
- This tool requires a native Windows helper for NVDA integration
- Contact your team lead - they can help set this up for you
- Or run tests with **"Keyboard only"** enabled to skip NVDA

### CLI Tool Won't Install

**Problem**: `npm install` fails

**Solution**:
1. Check your internet connection
2. Verify Node.js is installed: `node --version`
3. Clear npm cache: `npm cache clean --force`
4. Try again: `npm install -g @bell-a11y/cli`

### NVDA Not Starting

**Problem**: Extension says NVDA is missing

**Solution**:
1. Install NVDA from https://www.nvaccess.org/ (free, open source)
2. Run tests with **"Keyboard only"** checked for faster tests without NVDA

---

## Getting Help

### Documentation
- Full README: Check the GitHub repository
- Report Issues: Use GitHub Issues

### Ask Your Team
- Ask your QA lead or the accessibility champion
- They can help troubleshoot setup issues

### More Information
- [Web Accessibility Initiative (WAI)](https://www.w3.org/WAI/)
- [ARIA Authoring Practices](https://www.w3.org/WAI/ARIA/apg/)

---

## Keeping Your Extension Updated

When a new version is released:

1. Download the latest `bell-a11y-extension.zip` from GitHub Releases
2. Extract it to a **new folder**
3. Go to `chrome://extensions/`
4. Remove the old extension
5. Load the new folder following the installation steps above

**Tip**: Create a folder structure like:
```
C:\Tools\
  ├── bell-a11y-extension-v0.7.0\
  ├── bell-a11y-extension-v0.8.0\  (newest - load this one)
  └── ...
```

This way you can keep old versions if needed.

---

## Command Line Tool Updates

```bash
npm install -g @bell-a11y/cli@latest
```

---

## Questions?

Contact:
- **For setup help**: Your team's tech lead
- **For feature requests**: GitHub Issues
- **For accessibility questions**: Your organization's a11y champion

Happy testing! 🎉
