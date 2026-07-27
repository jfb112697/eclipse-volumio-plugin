'use strict';

/**
 * Eclipse Broker — a Volumio music_service plugin that brokers Eclipse Music
 * addons (https://eclipsemusic.app/docs) into Volumio.
 *
 * Point it at an addon URL (Settings → Plugins → Eclipse Broker) and the
 * addon shows up as a Volumio music source: search results become browsable
 * songs/folders, albums/artists/playlists can be browsed, and playback is
 * resolved through the addon's stream endpoint and played via MPD.
 */

const fs = require('fs');
const libQ = require('kew');
const VConf = require('v-conf');
const AddonClient = require('./lib/addon-client');

const PLUGIN_NAME = 'eclipse_broker';
const ROOT_URI = 'eclipse';
const CACHE_MAX_ENTRIES = 500;
const MANIFEST_RETRY_MS = 15000;

/**
 * Bridges a native (async/await) promise into a kew promise, the promise
 * flavour Volumio core expects back from plugin methods.
 */
function toLibQ(nativePromise) {
  const defer = libQ.defer();
  Promise.resolve(nativePromise).then(
    (value) => defer.resolve(value),
    (err) => defer.reject(err instanceof Error ? err : new Error(String(err)))
  );
  return defer.promise;
}

function ControllerEclipseBroker(context) {
  this.context = context;
  this.commandRouter = context.coreCommand;
  this.logger = this.commandRouter.logger;

  this.config = null;
  this.mpdPlugin = null;
  this.client = null;
  this.manifest = null;
  this.manifestRetryAt = 0;
  this.addedSourceName = null;
  this.trackCache = new Map();
}

module.exports = ControllerEclipseBroker;

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

ControllerEclipseBroker.prototype.onVolumioStart = function () {
  const configFile = this.commandRouter.pluginManager.getConfigurationFile(this.context, 'config.json');
  this.config = new VConf();
  this.config.loadFile(configFile);
  return libQ.resolve();
};

ControllerEclipseBroker.prototype.onStart = function () {
  this.mpdPlugin = this.commandRouter.pluginManager.getPlugin('music_service', 'mpd');

  const url = (this.config.get('addon_url') || '').trim();
  if (url) {
    try {
      this.client = new AddonClient(url);
    } catch (err) {
      this.logger.error('[eclipse_broker] ' + err.message);
      this.client = null;
    }
  }

  this.addToBrowseSources();

  // Fetch the manifest in the background so a slow/offline addon never
  // delays Volumio's boot. The source is renamed once the manifest lands.
  if (this.client) {
    this.refreshManifest().catch(() => {});
  }

  return libQ.resolve();
};

ControllerEclipseBroker.prototype.onStop = function () {
  if (this.addedSourceName) {
    this.commandRouter.volumioRemoveToBrowseSources(this.addedSourceName);
    this.addedSourceName = null;
  }
  return libQ.resolve();
};

ControllerEclipseBroker.prototype.onRestart = function () {
  return libQ.resolve();
};

ControllerEclipseBroker.prototype.getConfigurationFiles = function () {
  return ['config.json'];
};

ControllerEclipseBroker.prototype.getConf = function (key) {
  return this.config.get(key);
};

ControllerEclipseBroker.prototype.setConf = function (key, value) {
  this.config.set(key, value);
};

// ---------------------------------------------------------------------------
// Settings UI
// ---------------------------------------------------------------------------

ControllerEclipseBroker.prototype.getUIConfig = function () {
  const defer = libQ.defer();

  try {
    const uiconf = JSON.parse(fs.readFileSync(__dirname + '/UIConfig.json', 'utf8'));
    const content = uiconf.sections[0].content;

    content[0].value = this.config.get('addon_url') || '';

    const quality = this.config.get('stream_quality');
    content[1].value = content[1].options.find((option) => option.value === quality) || content[1].options[0];

    defer.resolve(uiconf);
  } catch (err) {
    defer.reject(err);
  }

  return defer.promise;
};

ControllerEclipseBroker.prototype.saveAddonSettings = function (data) {
  return toLibQ(this._saveAddonSettings(data || {}));
};

ControllerEclipseBroker.prototype._saveAddonSettings = async function (data) {
  if (Object.prototype.hasOwnProperty.call(data, 'stream_quality')) {
    this.config.set('stream_quality', data.stream_quality);
  }

  const url = data.addon_url === undefined
    ? (this.config.get('addon_url') || '').trim()
    : String(data.addon_url || '').trim();

  if (!url) {
    this.config.set('addon_url', '');
    this.config.set('source_name', '');
    this.client = null;
    this.manifest = null;
    this.trackCache.clear();
    this.refreshBrowseSource();
    this.commandRouter.pushToastMessage('info', 'Eclipse Broker', 'Addon URL cleared — the source is disabled.');
    return;
  }

  let client;
  try {
    client = new AddonClient(url);
  } catch (err) {
    this.commandRouter.pushToastMessage('error', 'Eclipse Broker', err.message);
    return;
  }

  try {
    const manifest = await client.getManifest();
  } catch (err) {
    // Keep the previous (working) configuration active on failure.
    this.commandRouter.pushToastMessage('error', 'Eclipse Broker', 'Could not load the addon manifest: ' + err.message);
    return;
  }

  this.client = client;
  this.manifest = manifest;
  this.trackCache.clear();
  this.config.set('addon_url', url);

  const name = manifest.name || manifest.id || 'Eclipse';
  this.config.set('source_name', name);
  this.refreshBrowseSource();

  this.commandRouter.pushToastMessage(
    'success',
    'Eclipse Broker',
    'Connected to "' + name + '"' + (manifest.version ? ' (v' + manifest.version + ')' : '')
  );
};

// ---------------------------------------------------------------------------
// Browse source registration
// ---------------------------------------------------------------------------

ControllerEclipseBroker.prototype.getSourceName = function () {
  if (this.manifest && (this.manifest.name || this.manifest.id)) {
    return this.manifest.name || this.manifest.id;
  }
  return this.config.get('source_name') || 'Eclipse';
};

ControllerEclipseBroker.prototype.addToBrowseSources = function () {
  const name = this.getSourceName();
  this.commandRouter.volumioAddToBrowseSources({
    name,
    uri: ROOT_URI,
    plugin_type: 'music_service',
    plugin_name: PLUGIN_NAME
  });
  this.addedSourceName = name;
};

ControllerEclipseBroker.prototype.refreshBrowseSource = function () {
  if (this.addedSourceName) {
    this.commandRouter.volumioRemoveToBrowseSources(this.addedSourceName);
    this.addedSourceName = null;
  }
  this.addToBrowseSources();
};

/**
 * Fetches (or refetches) the addon manifest, persisting the addon's display
 * name and renaming the browse source if it changed.
 */
ControllerEclipseBroker.prototype.refreshManifest = async function () {
  if (!this.client) return null;

  const previousName = this.getSourceName();

  try {
    this.manifest = await this.client.getManifest();
  } catch (err) {
    this.manifest = null;
    this.logger.error('[eclipse_broker] Could not fetch addon manifest: ' + err.message);
    throw err;
  }

  const name = this.manifest.name || this.manifest.id || null;
  if (name && name !== this.config.get('source_name')) {
    this.config.set('source_name', name);
  }
  if (this.getSourceName() !== previousName) {
    this.refreshBrowseSource();
  }

  this.logger.info('[eclipse_broker] Connected to Eclipse addon "' + this.getSourceName() + '"');
  return this.manifest;
};

/**
 * Guarantees a configured client with a loaded manifest, retrying a failed
 * addon at most once every MANIFEST_RETRY_MS.
 */
ControllerEclipseBroker.prototype.ensureReady = async function () {
  if (!this.client) {
    throw new Error('No Eclipse addon configured. Set the addon URL in Settings → Plugins → Eclipse Broker.');
  }
  if (this.manifest) return;

  const now = Date.now();
  if (now - this.manifestRetryAt < MANIFEST_RETRY_MS) {
    throw new Error('Eclipse addon is currently unreachable — retrying shortly.');
  }
  this.manifestRetryAt = now;
  await this.refreshManifest();
};

// ---------------------------------------------------------------------------
// Browsing (handleBrowseUri)
// ---------------------------------------------------------------------------

ControllerEclipseBroker.prototype.handleBrowseUri = function (curUri) {
  return toLibQ(this._handleBrowseUri(curUri));
};

ControllerEclipseBroker.prototype._handleBrowseUri = async function (curUri) {
  const uri = String(curUri || '').replace(/\/+$/, '') || ROOT_URI;

  if (uri === ROOT_URI) {
    return this._browseRoot();
  }

  const parsed = this.parseUri(uri);
  switch (parsed.kind) {
    case 'album': return this._browseAlbum(parsed.id);
    case 'artist': return this._browseArtist(parsed.id);
    case 'playlist': return this._browsePlaylist(parsed.id);
    default: throw new Error('Unknown URI: ' + curUri);
  }
};

ControllerEclipseBroker.prototype._browseRoot = async function () {
  const items = [];

  if (!this.client) {
    items.push(this.infoItem('No Eclipse addon configured', 'fa fa-exclamation-circle'));
    items.push(this.infoItem('Set the addon URL in Settings → Plugins → Eclipse Broker', 'fa fa-cog'));
  } else {
    try {
      await this.ensureReady();
    } catch (err) {
      this.logger.info('[eclipse_broker] Root browse: ' + err.message);
    }

    if (this.manifest) {
      const manifest = this.manifest;
      items.push(this.infoItem(
        (manifest.name || 'Eclipse addon') + (manifest.version ? ' · v' + manifest.version : ''),
        'fa fa-plug'
      ));
      if (manifest.description) {
        items.push(this.infoItem(manifest.description, 'fa fa-info-circle'));
      }
      items.push(this.infoItem(
        'Use Volumio Search and select "' + this.getSourceName() + '" to find music',
        'fa fa-search'
      ));
    } else {
      items.push(this.infoItem('Addon unreachable — check the addon URL in the plugin settings', 'fa fa-exclamation-triangle'));
    }
  }

  return {
    navigation: {
      prev: { uri: '/' },
      lists: [{ title: this.getSourceName(), availableListViews: ['list'], items }]
    }
  };
};

ControllerEclipseBroker.prototype._browseAlbum = async function (id) {
  await this.ensureReady();
  const { album, tracks } = await this.client.getAlbum(id);
  this.cacheTracks(tracks);

  let title = album.title || 'Album';
  if (album.artist) title += ' — ' + album.artist;
  if (album.year) title += ' (' + album.year + ')';

  return {
    navigation: {
      prev: { uri: ROOT_URI },
      lists: [{
        title,
        availableListViews: ['list'],
        items: tracks.map((track) => this.trackToItem(track))
      }]
    }
  };
};

ControllerEclipseBroker.prototype._browseArtist = async function (id) {
  await this.ensureReady();
  const { artist, topTracks, albums } = await this.client.getArtist(id);
  this.cacheTracks(topTracks);

  const lists = [];
  if (topTracks.length) {
    lists.push({
      title: 'Top Tracks',
      icon: 'fa fa-music',
      availableListViews: ['list'],
      items: topTracks.map((track) => this.trackToItem(track))
    });
  }
  if (albums.length) {
    lists.push({
      title: 'Albums',
      icon: 'fa fa-dot-circle-o',
      availableListViews: ['list', 'grid'],
      items: albums.map((album) => this.albumToItem(album))
    });
  }
  if (!lists.length) {
    lists.push({
      title: artist.name || 'Artist',
      availableListViews: ['list'],
      items: [this.infoItem('No content available for this artist', 'fa fa-info-circle')]
    });
  }

  return { navigation: { prev: { uri: ROOT_URI }, lists } };
};

ControllerEclipseBroker.prototype._browsePlaylist = async function (id) {
  await this.ensureReady();
  const { playlist, tracks } = await this.client.getPlaylist(id);
  this.cacheTracks(tracks);

  let title = playlist.title || 'Playlist';
  if (playlist.creator) title += ' — ' + playlist.creator;

  return {
    navigation: {
      prev: { uri: ROOT_URI },
      lists: [{
        title,
        availableListViews: ['list'],
        items: tracks.map((track) => this.trackToItem(track))
      }]
    }
  };
};

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

ControllerEclipseBroker.prototype.search = function (query) {
  const value = typeof query === 'string' ? query : (query && query.value) || '';
  return toLibQ(this._search(value));
};

ControllerEclipseBroker.prototype._search = async function (value) {
  if (!this.client || !value || !value.trim()) return [];

  await this.ensureReady();

  const results = await this.client.search(value.trim());
  this.cacheTracks(results.tracks);

  const lists = [];
  if (results.tracks.length) {
    lists.push({
      title: 'Tracks',
      icon: 'fa fa-music',
      availableListViews: ['list'],
      items: results.tracks.map((track) => this.trackToItem(track))
    });
  }
  if (results.albums.length) {
    lists.push({
      title: 'Albums',
      icon: 'fa fa-dot-circle-o',
      availableListViews: ['list', 'grid'],
      items: results.albums.map((album) => this.albumToItem(album))
    });
  }
  if (results.artists.length) {
    lists.push({
      title: 'Artists',
      icon: 'fa fa-user',
      availableListViews: ['list', 'grid'],
      items: results.artists.map((artist) => this.artistToItem(artist))
    });
  }
  if (results.playlists.length) {
    lists.push({
      title: 'Playlists',
      icon: 'fa fa-list-ul',
      availableListViews: ['list', 'grid'],
      items: results.playlists.map((playlist) => this.playlistToItem(playlist))
    });
  }
  return lists;
};

// ---------------------------------------------------------------------------
// explodeUri / getTrackInfo
// ---------------------------------------------------------------------------

ControllerEclipseBroker.prototype.explodeUri = function (uri) {
  return toLibQ(this._explodeUri(uri));
};

ControllerEclipseBroker.prototype._explodeUri = async function (uri) {
  const parsed = this.parseUri(uri);

  if (parsed.kind === 'track') {
    // Track metadata comes from the session cache (populated by search and
    // browsing); a cache miss still yields a playable, minimally-tagged entry.
    const cached = this.trackCache.get(parsed.id);
    return [this.trackToQueueItem(cached || { id: parsed.id })];
  }

  await this.ensureReady();

  if (parsed.kind === 'album') {
    const { tracks } = await this.client.getAlbum(parsed.id);
    this.cacheTracks(tracks);
    return tracks.map((track) => this.trackToQueueItem(track));
  }
  if (parsed.kind === 'artist') {
    const { topTracks } = await this.client.getArtist(parsed.id);
    this.cacheTracks(topTracks);
    return topTracks.map((track) => this.trackToQueueItem(track));
  }
  if (parsed.kind === 'playlist') {
    const { tracks } = await this.client.getPlaylist(parsed.id);
    this.cacheTracks(tracks);
    return tracks.map((track) => this.trackToQueueItem(track));
  }

  throw new Error('Cannot explode URI: ' + uri);
};

ControllerEclipseBroker.prototype.getTrackInfo = function (uri) {
  return toLibQ((async () => {
    const parsed = this.parseUri(uri);
    const cached = parsed.kind === 'track' ? this.trackCache.get(parsed.id) : null;
    const track = cached || { id: parsed.id };

    return [{
      service: PLUGIN_NAME,
      type: 'song',
      title: track.title || 'Track ' + track.id,
      artist: track.artist || '',
      album: track.album || '',
      albumart: track.artworkUrl || '',
      duration: track.duration || 0,
      uri: ROOT_URI + '/track/' + encodeURIComponent(track.id)
    }];
  })());
};

// ---------------------------------------------------------------------------
// Playback (via MPD)
// ---------------------------------------------------------------------------

ControllerEclipseBroker.prototype.clearAddPlayTrack = function (track) {
  return toLibQ((async () => {
    const streamUrl = await this.resolveStreamUrl(track.uri);
    const safeUri = streamUrl.replace(/"/g, '\\"');

    await this.mpdCommand('stop');
    await this.mpdCommand('clear');
    await this.mpdCommand('consume 1');
    const addReply = await this.mpdCommand('addid "' + safeUri + '"');
    const idMatch = /Id:\s*(\d+)/.exec(addReply || '');
    if (idMatch) {
      await this.mpdCommand('playid ' + idMatch[1]);
    } else {
      await this.mpdCommand('play');
    }
  })());
};

ControllerEclipseBroker.prototype.prefetch = function (track) {
  return toLibQ((async () => {
    const streamUrl = await this.resolveStreamUrl(track.uri);
    const safeUri = streamUrl.replace(/"/g, '\\"');

    await this.mpdCommand('add "' + safeUri + '"');
    await this.mpdCommand('consume 1');
  })());
};

ControllerEclipseBroker.prototype.stop = function () {
  return this.mpdCommand('stop');
};

ControllerEclipseBroker.prototype.pause = function () {
  return this.mpdCommand('pause 1');
};

ControllerEclipseBroker.prototype.resume = function () {
  return this.mpdCommand('pause 0');
};

ControllerEclipseBroker.prototype.seek = function (position) {
  const seconds = Math.max(0, Math.round(Number(position) || 0));
  return this.mpdCommand('seekcur ' + seconds);
};

/**
 * Resolves the playable URL for an eclipse/track/{id} URI. Tracks that carry
 * a direct streamURL (per the Eclipse spec) skip the /stream round-trip;
 * everything else is resolved at playback time so expiring URLs stay fresh.
 */
ControllerEclipseBroker.prototype.resolveStreamUrl = async function (uri) {
  const parsed = this.parseUri(uri);

  const cached = this.trackCache.get(parsed.id);
  if (cached && cached.streamUrl) {
    return cached.streamUrl;
  }

  await this.ensureReady();

  const quality = (this.config.get('stream_quality') || '').trim();
  const stream = await this.client.getStream(parsed.id, quality || null);
  return stream.url;
};

ControllerEclipseBroker.prototype.mpdCommand = function (command) {
  if (!this.mpdPlugin) {
    throw new Error('MPD plugin is not available');
  }
  return this.mpdPlugin.sendMpdCommand(command, []);
};

// ---------------------------------------------------------------------------
// URI parsing, cache and item mappers
// ---------------------------------------------------------------------------

ControllerEclipseBroker.prototype.parseUri = function (uri) {
  const parts = String(uri || '').replace(/\/+$/, '').split('/');
  if (parts[0] !== ROOT_URI || parts.length < 3) {
    throw new Error('Not an Eclipse URI: ' + uri);
  }
  return { kind: parts[1], id: decodeURIComponent(parts.slice(2).join('/')) };
};

ControllerEclipseBroker.prototype.cacheTracks = function (tracks) {
  for (const track of tracks || []) {
    if (track && track.id) {
      this.trackCache.set(track.id, track);
    }
  }
  while (this.trackCache.size > CACHE_MAX_ENTRIES) {
    this.trackCache.delete(this.trackCache.keys().next().value);
  }
};

ControllerEclipseBroker.prototype.trackToQueueItem = function (track) {
  return {
    uri: ROOT_URI + '/track/' + encodeURIComponent(track.id),
    service: PLUGIN_NAME,
    name: track.title || 'Track ' + track.id,
    artist: track.artist || '',
    album: track.album || '',
    albumart: track.artworkUrl || '',
    duration: track.duration || 0,
    tracknumber: track.trackNumber || 0,
    type: 'track',
    trackType: 'eclipse'
  };
};

ControllerEclipseBroker.prototype.trackToItem = function (track) {
  return {
    service: PLUGIN_NAME,
    type: 'song',
    title: track.title,
    artist: track.artist || '',
    album: track.album || '',
    albumart: track.artworkUrl || '',
    duration: track.duration || undefined,
    uri: ROOT_URI + '/track/' + encodeURIComponent(track.id)
  };
};

ControllerEclipseBroker.prototype.albumToItem = function (album) {
  return {
    service: PLUGIN_NAME,
    type: 'folder',
    title: album.title,
    artist: album.artist || '',
    albumart: album.artworkUrl || '',
    uri: ROOT_URI + '/album/' + encodeURIComponent(album.id)
  };
};

ControllerEclipseBroker.prototype.artistToItem = function (artist) {
  return {
    service: PLUGIN_NAME,
    type: 'folder',
    title: artist.name,
    albumart: artist.artworkUrl || '',
    uri: ROOT_URI + '/artist/' + encodeURIComponent(artist.id)
  };
};

ControllerEclipseBroker.prototype.playlistToItem = function (playlist) {
  return {
    service: PLUGIN_NAME,
    type: 'folder',
    title: playlist.title,
    artist: playlist.creator || '',
    albumart: playlist.artworkUrl || '',
    uri: ROOT_URI + '/playlist/' + encodeURIComponent(playlist.id)
  };
};

ControllerEclipseBroker.prototype.infoItem = function (title, icon) {
  return {
    service: PLUGIN_NAME,
    type: 'item-no-menu',
    title,
    icon,
    uri: ROOT_URI
  };
};
