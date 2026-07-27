'use strict';

/**
 * On-device verification for the eclipse_broker plugin.
 *
 * Drives Volumio's websocket API (the same one the UI uses) from the Pi
 * itself and checks the plugin end to end:
 *   1. browse the source root        (browseLibrary 'eclipse')
 *   2. search through the plugin     (search 'daft punk')
 *   3. browse the first album found  (browseLibrary 'eclipse/album/<id>')
 *   4. with --play: plays a track for a few seconds at low volume,
 *      verifies state, then stops and restores the previous volume.
 *
 * Usage on the Pi:  node ~/eclipse_broker/test/volumio-verify.js [--play]
 */

const io = require('/volumio/node_modules/socket.io-client');

const PLAY = process.argv.includes('--play');
const PLAY_MS = 6000;
const TEST_VOLUME = 10;
const QUERY = 'daft punk';

const socket = io.connect('http://127.0.0.1:3000', { reconnection: false });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function once(event, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout waiting for "' + event + '"')), timeoutMs);
    socket.once(event, (data) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

function call(emitEvent, payload, pushEvent, timeoutMs) {
  const pending = once(pushEvent, timeoutMs);
  socket.emit(emitEvent, payload);
  return pending;
}

function listsOf(navigation) {
  return ((navigation && navigation.lists) || []);
}

(async () => {
  await once('connect');
  console.log('✓ connected to Volumio backend');

  // 1. Root browse
  const root = await call('browseLibrary', { uri: 'eclipse' }, 'pushBrowseLibrary');
  const rootItems = listsOf(root.navigation).flatMap((list) => list.items || []);
  if (!rootItems.length) throw new Error('root browse returned no items');
  console.log('✓ root browse:', rootItems.map((item) => '"' + item.title + '"').join(', '));

  // 2. Search (this Volumio answers 'search' with 'pushBrowseLibrary')
  const results = await call('search', { value: QUERY }, 'pushBrowseLibrary', 25000);
  const allLists = Array.isArray(results) ? results : listsOf(results.navigation || results);
  const ourLists = allLists.filter((list) =>
    (list.items || []).some((item) => item.service === 'eclipse_broker'));
  if (!ourLists.length) {
    console.error('search returned:', JSON.stringify(results).slice(0, 500));
    throw new Error('no eclipse_broker results in search');
  }
  const ourItems = ourLists.flatMap((list) => list.items || []);
  const track = ourItems.find((item) => item.type === 'song');
  const album = ourItems.find((item) => /^eclipse\/album\//.test(item.uri || ''));
  const artist = ourItems.find((item) => /^eclipse\/artist\//.test(item.uri || ''));
  console.log('✓ search "' + QUERY + '":', ourLists.map((list) => (list.items || []).length + ' ' + list.title).join(', '));
  if (track) console.log('  first track:', track.artist, '-', track.title, '|', track.uri);

  // 3. Browse the first album from the search results
  if (album) {
    const albumPage = await call('browseLibrary', { uri: album.uri }, 'pushBrowseLibrary', 25000);
    const albumLists = listsOf(albumPage.navigation);
    const count = albumLists.reduce((sum, list) => sum + (list.items || []).length, 0);
    console.log('✓ album browse:', '"' + (albumLists[0] && albumLists[0].title) + '",', count, 'tracks');
  } else {
    console.log('- album browse: no album in search results, skipped');
  }

  // 4. Browse the first artist (top tracks + albums)
  if (artist) {
    const artistPage = await call('browseLibrary', { uri: artist.uri }, 'pushBrowseLibrary', 25000);
    const sections = listsOf(artistPage.navigation).map((list) => (list.items || []).length + ' ' + list.title);
    console.log('✓ artist browse:', sections.join(', '));
  } else {
    console.log('- artist browse: no artist in search results, skipped');
  }

  // 5. Playback
  if (PLAY) {
    if (!track) throw new Error('no track to play');
    const before = await call('getState', {}, 'pushState');
    console.log('  state before play:', before.status, '| volume', before.volume);

    socket.emit('volume', TEST_VOLUME);
    await sleep(500);
    socket.emit('replaceAndPlay', { service: track.service, type: track.type, title: track.title, uri: track.uri });
    await sleep(PLAY_MS);

    const playing = await call('getState', {}, 'pushState');
    console.log('  state while playing:', JSON.stringify({
      status: playing.status, title: playing.title, artist: playing.artist,
      service: playing.service, seek: playing.seek, duration: playing.duration,
      samplerate: playing.samplerate, bitdepth: playing.bitdepth
    }));

    socket.emit('stop');
    await sleep(500);
    socket.emit('volume', before.volume === undefined ? 50 : before.volume);

    if (playing.status !== 'play') throw new Error('expected status "play", got "' + playing.status + '"');
    if (playing.service !== 'eclipse_broker') throw new Error('expected service eclipse_broker, got ' + playing.service);
    if (!(playing.seek > 0)) throw new Error('seek did not advance (stream not playing?)');
    console.log('✓ playback: playing, seek advanced to', Math.round(playing.seek / 1000) + 's, volume restored');
  }

  console.log('\nAll on-device checks passed.');
  socket.disconnect();
  process.exit(0);
})().catch((err) => {
  console.error('\nVERIFY FAILED:', err.message || err);
  socket.disconnect();
  process.exit(1);
});
