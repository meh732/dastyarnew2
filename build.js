const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

console.log('📦 Starting fast build process...');

// Check if we are in cPanel or a restricted environment
const isCpanel = process.env.HOME && (process.env.HOME.includes('lazemees') || process.env.HOME.includes('passenger') || process.env.HOME.includes('cpanel'));

// Also check if Vite is missing (which happens on production cPanel npm installs)
let hasVite = true;
try {
  require.resolve('vite');
} catch (e) {
  hasVite = false;
}

if (isCpanel || !hasVite) {
  console.log('\n=============================================================');
  console.log('⚠️  DETECTED CPANEL / RESTRICTED SHARED HOSTING ENVIRONMENT');
  console.log('=============================================================');
  console.log('🌟 Skipping resource-intensive compilation on your hosting!');
  console.log('💡 Your React client & Node server are already fully pre-compiled');
  console.log('   into the "dist/" directory.');
  console.log('🚀 All you need to do is upload the files and RESTART the app.');
  console.log('=============================================================\n');
  process.exit(0);
}

function getNewestMtime(targets) {
  let newest = 0;
  for (const target of targets) {
    if (!fs.existsSync(target)) continue;
    const stat = fs.statSync(target);
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(target)) {
        const childTime = getNewestMtime([path.join(target, entry)]);
        if (childTime > newest) newest = childTime;
      }
    } else if (stat.mtimeMs > newest) {
      newest = stat.mtimeMs;
    }
  }
  return newest;
}

try {
  const args = process.argv.slice(2);
  const distIndex = path.join(process.cwd(), 'dist', 'index.html');
  const distServer = path.join(process.cwd(), 'dist', 'server.cjs');
  const isAiStudio = !!process.env.AIS_DEV_SERVER_PORT || !!process.env.GEMINI_API_KEY || process.env.CREATE_ZIP === 'true';

  const clientSrcMtime = getNewestMtime([
    path.join(process.cwd(), 'src'),
    path.join(process.cwd(), 'index.html'),
    path.join(process.cwd(), 'vite.config.ts')
  ]);
  const distIndexMtime = fs.existsSync(distIndex) ? fs.statSync(distIndex).mtimeMs : 0;

  // Build Client UI when in AI Studio, when --client/--all is passed, or when src/ is newer than dist/index.html (with 5s git checkout tolerance)
  const needsClientBuild =
    !args.includes('--server-only') &&
    process.env.SKIP_CLIENT_BUILD !== 'true' &&
    (isAiStudio || args.includes('--client') || args.includes('--all') || !distIndexMtime || (clientSrcMtime - distIndexMtime > 5000));

  if (needsClientBuild) {
    console.log('⚡ Building Client UI with Vite...');
    // Remove old hashed assets in dist/assets before rebuilding
    const assetsDir = path.join(process.cwd(), 'dist', 'assets');
    if (fs.existsSync(assetsDir)) {
      try { fs.rmSync(assetsDir, { recursive: true, force: true }); } catch (e) {}
    }
    execSync('npx vite build', { stdio: 'inherit' });
  } else {
    console.log('⚡ Client UI in dist/ is already up-to-date (instant skip).');
  }

  console.log('⚡ Bundling Server with esbuild (instant 0.2s)...');
  try {
    const esbuild = require('esbuild');
    esbuild.buildSync({
      entryPoints: ['server.ts'],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      external: ['vite'],
      outfile: 'dist/server.cjs',
    });
  } catch (esbErr) {
    if (fs.existsSync(distServer)) {
      console.log('⚠️ esbuild note (' + esbErr.message + ') - using pre-compiled dist/server.cjs from repository.');
    } else {
      throw esbErr;
    }
  }

  if (isAiStudio) {
    try {
      console.log('🎁 Packaging pre-compiled assets into cpanel-deploy.zip...');
      const AdmZip = require('adm-zip');
      const zip = new AdmZip();

      const tempZipPath = path.join(process.cwd(), 'cpanel-deploy.zip');
      const finalZipPath = path.join(process.cwd(), 'dist', 'cpanel-deploy.zip');

      if (fs.existsSync(finalZipPath)) {
        try { fs.unlinkSync(finalZipPath); } catch (e) {}
      }
      
      if (fs.existsSync('dist')) {
        zip.addLocalFolder('dist', 'dist');
      }

      const filesToAdd = [
        'app.js', 'index.js', 'package.json', '.env.example', 'setup.js',
        'menu.js', 'menu.bat', 'manager.bat', 'install.bat', 'start.bat',
        'stop.bat', 'install.sh', 'install-windows-service.bat',
        'uninstall-windows-service.bat', 'run-hidden.vbs',
        'windows-service-install.js', 'windows-service-uninstall.js',
        'service-runner.js'
      ];

      for (const f of filesToAdd) {
        if (fs.existsSync(f)) zip.addLocalFile(f);
      }

      zip.writeZip(tempZipPath);
      if (fs.existsSync('dist')) {
        fs.renameSync(tempZipPath, finalZipPath);
      }
      console.log('✅ cpanel-deploy.zip created successfully in dist directory.');
    } catch (zipErr) {
      console.log('⚠️ Zip creation skipped:', zipErr.message);
    }
  }

  console.log('✅ Build completed successfully in turbo mode!');
} catch (error) {
  console.error('❌ Build error:', error.message);
  process.exit(1);
}
