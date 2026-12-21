# Release Checklist for v0.9.0+

Use this checklist for every new release to ensure everything is included and working.

## 📋 Pre-Release (Code Ready)

- [ ] All code changes committed
- [ ] Tests passing (`npm test`)
- [ ] No linting errors (`npm run lint`)
- [ ] TypeScript compiling (`npm run typecheck`)

## 🔄 Version Update

- [ ] Update version in `packages/core/package.json`
- [ ] Update version in `packages/cli/package.json`
- [ ] Update version in `packages/host/package.json`
- [ ] Update version in `packages/extension/package.json`
- [ ] Update version in `packages/extension/manifest.json`

**Quick version update command:**
```bash
# Edit all 5 files with new version (e.g., 0.9.0)
# Or use find and replace across all package.json and manifest.json files
```

## 🏗️ Build

- [ ] Run build: `npm run build`
- [ ] Verify no errors
- [ ] Check that `packages/host/dist/index.js` exists
- [ ] Check that `packages/extension/` has updated manifest

## 📦 Package Release

- [ ] Run installer build: `npm run build-installer`
- [ ] Verify output includes:
  - `✅ Copied comprehensive installer`
  - `bell-a11y-complete-setup.ps1`
- [ ] Verify `dist/` contains:
  - `bell-a11y-complete-setup.ps1` (8+ KB)
  - `bell-a11y-setup.ps1` (optional, older fallback)

## 📂 Build Verification

```bash
# After npm run build-installer, check dist/
ls -la dist/

# Should show:
# -rw-r--r-- ... bell-a11y-complete-setup.ps1 (8.44 KB)
# -rw-r--r-- ... bell-a11y-extension.zip (if built)
```

## 🏷️ Git Tagging

- [ ] Commit all version changes
- [ ] Create git tag: `git tag v0.9.0` (use actual version)
- [ ] Push to GitHub: `git push origin main --tags`
- [ ] GitHub Actions automatically creates release

## ✅ Release Verification

After GitHub Actions completes:

1. Go to: https://github.com/JamesBayford/bell-a11y-tester/releases
2. Find the new release (e.g., v0.9.0)
3. Verify files included:
   - [ ] `bell-a11y-complete-setup.ps1` (main installer)
   - [ ] `bell-a11y-extension.zip` (optional)
   - [ ] Release notes/description

## 🧪 Test on Clean System (Recommended)

For a comprehensive test, have a team member test on a machine that:
- Doesn't have Node.js installed
- Doesn't have NVDA installed
- Runs the `bell-a11y-complete-setup.ps1` script
- Verifies that everything installs successfully

## 📢 Communication

Send team message:

```
📢 New version available!

Download: https://github.com/JamesBayford/bell-a11y-tester/releases/download/v0.9.0/bell-a11y-complete-setup.ps1

Changes in this version:
- [List your changes]

Setup:
1. Download bell-a11y-complete-setup.ps1
2. Right-click → Run with PowerShell
3. Done!

Questions? Check EASY-SETUP.md in the repo.
```

## 🔄 Future Release Steps

For v0.9.1, v0.10.0, etc:
1. Make code changes
2. Update version (5 files)
3. `npm run build`
4. `npm run build-installer`
5. Git commit and tag
6. `git push origin main --tags`
7. Done! GitHub Actions publishes automatically

## 📝 Release Notes Template

When creating the GitHub Release, use this template:

```markdown
## v0.9.0 - [Release Date]

### ✨ New Features
- [Feature 1]
- [Feature 2]

### 🐛 Bug Fixes
- [Fix 1]
- [Fix 2]

### 🔧 Technical Changes
- [Change 1]

### 📥 Installation

**Easy Setup** (Recommended):
1. Download `bell-a11y-complete-setup.ps1`
2. Right-click → Run with PowerShell
3. Done! Everything installs automatically

**What's installed:**
- Node.js (if missing)
- NVDA (if missing)
- Bell A11y Tester integration

**Manual Setup:**
See TEAM-INSTALLATION.md for manual installation steps.

### 🙏 Thanks
Thanks to everyone who tested and provided feedback!

---

[Include full changelog below]
```

## 🆘 Troubleshooting

**GitHub Actions failed?**
- Check the Actions tab on GitHub
- Review the error logs
- Fix the issue and try again (don't manually create release)

**Files missing from release?**
- Run `npm run build-installer` again locally
- Verify files exist in `dist/`
- Delete the GitHub release and recreate tag

**Team can't download?**
- Verify GitHub is accessible from your network
- Check release is published (not in draft)
- Try direct download link: `https://github.com/JamesBayford/bell-a11y-tester/releases/download/vX.Y.Z/bell-a11y-complete-setup.ps1`

---

**Remember:** The build system handles most of this automatically. You just need to:
1. Update version numbers
2. Commit code
3. Tag release
4. Push to GitHub

Everything else is automatic! 🚀
