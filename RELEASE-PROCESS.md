# Release Process for Bell A11y Tester

This guide explains how to publish a new release that your team can access.

## Quick Start (Recommended)

The entire release process is **automated via GitHub Actions**. You just need to create a git tag!

### Step 1: Update Version Number

Update the version in all package.json files:

```bash
# packages/core/package.json
# packages/cli/package.json
# packages/extension/package.json
# packages/host/package.json
```

Change:
```json
"version": "0.7.1"
```
to:
```json
"version": "0.8.0"
```

### Step 2: Commit Your Changes

```bash
git add .
git commit -m "Release v0.8.0

- Add accessibility check for ARIA labels
- Fix keyboard navigation in modals
- Improve report UI

Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

### Step 3: Create a Release Tag

```bash
# Create and push a tag - this automatically triggers the release workflow
git tag v0.8.0
git push origin v0.8.0
```

That's it! GitHub Actions will now:
1. ✅ Build your project
2. ✅ Package the Chrome extension
3. ✅ Create a GitHub Release with the zip file attached
4. ✅ Your team can download and use the extension immediately

---

## Monitoring the Release

1. Go to your GitHub repository
2. Click the **"Actions"** tab
3. Look for the "Release" workflow
4. Watch it complete (usually 2-3 minutes)

When done:
- Go to **"Releases"** tab
- Click the latest release
- Download `bell-a11y-extension.zip`

---

## Manual Release (If Automation Fails)

If you need to manually create a release:

### Step 1: Build the Extension

```bash
npm run build
node scripts/build-extension.mjs
```

This creates `dist/bell-a11y-extension.zip`

### Step 2: Create GitHub Release Manually

1. Go to your GitHub repository
2. Click **"Releases"** → **"Draft a new release"**
3. **Tag version**: `v0.8.0` (must start with 'v')
4. **Release title**: `Bell A11y Tester v0.8.0`
5. **Description**: Write what changed
6. **Upload binaries**: Drag and drop `dist/bell-a11y-extension.zip`
7. Click **"Publish release"**

---

## Communication Template

After publishing a release, you can share this with your team:

---

### 📢 New Bell A11y Tester Release Available

**Version**: 0.8.0

**What's New**:
- Add accessibility check for ARIA labels
- Fix keyboard navigation in modals
- Improve report UI

**How to Update**:

1. Download the latest extension from [Releases](https://github.com/[your-org]/bell-a11y-tester/releases)
2. Extract the ZIP file
3. Remove the old version from Chrome (chrome://extensions → Remove)
4. Load the new version (chrome://extensions → Load unpacked)

**Questions?** Check the [Team Installation Guide](./TEAM-INSTALLATION.md)

---

## Troubleshooting

### "Release workflow failed"

1. Check the error in the GitHub Actions logs
2. Common issues:
   - Version number not updated in all files
   - Build errors (run `npm run build` locally to check)
   - Missing permissions

### "ZIP file not attached to release"

Check that `scripts/build-extension.mjs` ran successfully:

```bash
npm run build
node scripts/build-extension.mjs
ls -la dist/bell-a11y-extension.zip
```

### Manual build command

If automated release fails, you can manually build and release:

```bash
# Build everything
npm ci
npm run build
npm test  # optional but recommended

# Package extension
node scripts/build-extension.mjs

# Check the ZIP was created
ls -la dist/bell-a11y-extension.zip
```

Then manually upload to GitHub Releases.

---

## Version Numbering

Use **semantic versioning** (MAJOR.MINOR.PATCH):

- **v0.8.0** (MINOR): New features, backward compatible
- **v0.8.1** (PATCH): Bug fixes only
- **v1.0.0** (MAJOR): Breaking changes

---

## Files to Update for a Release

When releasing version X.Y.Z, update these files:

```
packages/cli/package.json              → "version": "X.Y.Z"
packages/core/package.json             → "version": "X.Y.Z"
packages/extension/package.json        → "version": "X.Y.Z"
packages/host/package.json             → "version": "X.Y.Z"
```

Optionally update root `package.json` too if it has a version field.

---

## Checklist Before Release

- [ ] All tests passing locally: `npm test`
- [ ] Code lints cleanly: `npm run lint`
- [ ] Build succeeds: `npm run build`
- [ ] Extension builds: `node scripts/build-extension.mjs`
- [ ] Version numbers updated in all packages
- [ ] Commit message is clear and descriptive
- [ ] Tag created with correct version number

---

## Questions?

Refer to:
- [Team Installation Guide](./TEAM-INSTALLATION.md) - For team members installing the tool
- GitHub Actions Documentation - For workflow details
- Your team lead - For release strategy questions
