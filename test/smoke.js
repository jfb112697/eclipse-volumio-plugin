'use strict';

/**
 * Smoke test for the Eclipse addon client.
 *
 * Exercises the addon API the plugin depends on — manifest, search, album,
 * artist and stream resolution — against a live addon. This validates the
 * addon side of the broker; it does not require a running Volumio.
 *
 * Usage:
 *   npm test
 *   node test/smoke.js [addon-base-url]
 *
 * Defaults to the public "Cloud" development addon.
 */

const assert = require('assert');
const AddonClient = require('../lib/addon-client');

const DEFAULT_ADDON = 'https://api.eclipsemusic.app/addon/kfoz9oamcll1/music';
const baseUrl = process.argv[2] || DEFAULT_ADDON;

(async () => {
  // Deliberately pass the manifest URL to verify base-URL normalization.
  const client = new AddonClient(baseUrl.replace(/\/+$/, '') + '/manifest.json');

  const manifest = await client.getManifest();
  assert(manifest && (manifest.name || manifest.id), 'manifest has a name or id');
  console.log('✓ manifest:', manifest.name || manifest.id, manifest.version || '');

  const results = await client.search('daft punk');
  assert(results.tracks.length > 0, 'search returns tracks');
  const track = results.tracks[0];
  assert(track.id && track.title && track.artist, 'track is normalized (id/title/artist)');
  console.log(
    '✓ search:',
    results.tracks.length + ' tracks,',
    results.albums.length + ' albums,',
    results.artists.length + ' artists',
    '— first:', track.artist, '-', track.title
  );

  if (results.albums.length) {
    const { album, tracks } = await client.getAlbum(results.albums[0].id);
    assert(album.title && tracks.length > 0, 'album detail returns tracks');
    assert(tracks[0].id && tracks[0].title, 'album tracks are normalized');
    console.log('✓ album:', album.title, '—', tracks.length, 'tracks');
  } else {
    console.log('- album: addon returned no albums, skipped');
  }

  if (results.artists.length) {
    const { artist, topTracks, albums } = await client.getArtist(results.artists[0].id);
    assert(artist.name, 'artist detail returns a name');
    console.log('✓ artist:', artist.name, '—', topTracks.length, 'top tracks,', albums.length, 'albums');
  } else {
    console.log('- artist: addon returned no artists, skipped');
  }

  const stream = await client.getStream(track.id, 'LOSSLESS');
  assert(stream && /^https?:\/\//.test(stream.url), 'stream resolves to an http(s) URL');
  console.log('✓ stream:', stream.quality || '', '|', stream.url.slice(0, 80) + '...');

  console.log('\nAll smoke tests passed.');
})().catch((err) => {
  console.error('\nSMOKE TEST FAILED:', err.message || err);
  process.exit(1);
});
