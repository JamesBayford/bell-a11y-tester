# Quick Reference - Bell A11y Tester Distribution

## For Your Team: Getting Started

### Chrome Extension (Easiest - 5 minutes)
```
1. Download: GitHub Releases → bell-a11y-extension.zip
2. Extract the folder
3. Chrome: chrome://extensions/ → Enable "Developer mode"
4. Click "Load unpacked" → Select extracted folder
5. Done! Look for Bell A11y Tester icon in toolbar
```

### Command Line
```bash
npm install -g @bell-a11y/cli
bell-a11y --version
```

---

## For You: Publishing Releases

### Quick Release (3 steps)

```bash
# 1. Update version across all packages
node scripts/set-version.mjs 0.8.0

# 2. Commit and create tag
git add .
git commit -m "Release v0.8.0: description of changes

Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
git tag v0.8.0

# 3. Push to trigger automation
git push origin main
git push origin v0.8.0
```

**GitHub Actions automatically**:
- Builds everything ✓
- Packages extension.zip ✓
- Creates GitHub Release ✓
- Team can download immediately ✓

### Manual Build (if needed)
```bash
npm run build                     # Build all packages
node scripts/build-extension.mjs  # Package extension
# Creates: dist/bell-a11y-extension.zip
```

---

## Documentation Files

| File | Link | Purpose |
|------|------|---------|
| **TEAM-README.md** | [Open](./TEAM-README.md) | Team overview & getting started |
| **TEAM-INSTALLATION.md** | [Open](./TEAM-INSTALLATION.md) | Installation guide & troubleshooting |
| **RELEASE-PROCESS.md** | [Open](./RELEASE-PROCESS.md) | Detailed release instructions |

---

## Files Created This Session

```
✓ .github/workflows/release.yml        → GitHub Actions automation
✓ scripts/build-extension.mjs          → Extension packaging
✓ TEAM-README.md                        → Team overview
✓ TEAM-INSTALLATION.md                  → Installation guide
✓ RELEASE-PROCESS.md                    → Release guide
```

---

## GitHub Actions Workflow

**Triggers on**: Git tags starting with `v` (e.g., `v0.8.0`)

**What it does**:
1. Checks out code
2. Installs dependencies (npm ci)
3. Builds project (npm run build)
4. Packages extension (node scripts/build-extension.mjs)
5. Creates GitHub Release
6. Attaches bell-a11y-extension.zip
7. ✅ Done! Team can download

**Location**: `.github/workflows/release.yml`

---

## Common Commands

```bash
# Check what will be released
git status
git log --oneline -5

# Create a release
node scripts/set-version.mjs 0.8.0
git add .
git commit -m "Release v0.8.0"
git tag v0.8.0
git push origin main v0.8.0

# View releases
# → Go to GitHub repo → Releases tab

# Update locally to latest
npm install -g @bell-a11y/cli@latest  # CLI
# Extension: re-download zip from GitHub Releases
```

---

## Troubleshooting Quick Links

| Problem | Solution |
|---------|----------|
| "Release workflow failed" | Check GitHub Actions logs → Look for build errors |
| "ZIP not in release" | Manually run: `node scripts/build-extension.mjs` |
| "Team can't install extension" | Check TEAM-INSTALLATION.md → Troubleshooting section |
| "Version mismatch" | Rerun: `node scripts/set-version.mjs <version>` |

---

## Share with Your Team

Send them: **[TEAM-README.md](./TEAM-README.md)**

Or direct link to: **GitHub Releases** (they download the ZIP)

---

## Version Format

Always use **X.Y.Z** format:
- `v0.7.0` ✅ Correct
- `v0.7.1` ✅ Correct  
- `0.7.0` ❌ Missing 'v'
- `v0.7.0.1` ❌ Too many parts

---

## Need Help?

- **Installation issues?** → Check TEAM-INSTALLATION.md
- **Release issues?** → Check RELEASE-PROCESS.md
- **Team questions?** → Send TEAM-README.md
- **Build problems?** → Run locally: `npm run build`

---

## ✅ Ready to Go!

Your team distribution is set up. All you need to do is:

1. **Tag and push** when ready to release
2. **GitHub Actions handles the rest**
3. **Share GitHub Releases link** with your team

**Questions?** Check the docs or run `git log` to see the commit that set all this up.
