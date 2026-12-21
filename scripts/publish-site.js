// Copy only the public site into dist/. SQL, function source, and project
// config stay out of the published folder.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const dist = path.join(root, 'dist');

const files = [
  '404.html',
  'about.html',
  'chat.html',
  'community.html',
  'contact.html',
  'dashboard.html',
  'devotional.html',
  'manifest.json',
  'privacy.html',
  'reset-password.html',
  'resources.html',
  'sw.js',
  'terms.html'
];

const dirs = ['css', 'js', 'img', 'study'];

fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist, { recursive: true });

for (const file of files) {
  fs.copyFileSync(path.join(root, file), path.join(dist, file));
}

// The repo homepage is index.HTML. Publish it as index.html.
fs.copyFileSync(path.join(root, 'index.HTML'), path.join(dist, 'index.html'));

for (const dir of dirs) {
  fs.cpSync(path.join(root, dir), path.join(dist, dir), { recursive: true });
}

console.log('Published site files to dist/');
