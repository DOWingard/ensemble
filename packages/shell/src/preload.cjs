// The only bridge between the window's own page and the main process. Rekord and Studio get no
// preload at all: they talk to their servers and nothing else.
const {contextBridge, ipcRenderer} = require('electron');

contextBridge.exposeInMainWorld('ensemble', {
  getState: () => ipcRenderer.invoke('state:get'),
  onState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('state', listener);
    return () => ipcRenderer.removeListener('state', listener);
  },
  selectTab: (tab) => ipcRenderer.invoke('tab:select', tab),
  setOverlay: (on) => ipcRenderer.invoke('overlay:set', on),
  retryServer: (name) => ipcRenderer.invoke('server:retry', name),
  openLogs: () => ipcRenderer.invoke('logs:open'),
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    setRole: (id, value) => ipcRenderer.invoke('settings:setRole', id, value),
    setOption: (key, value) => ipcRenderer.invoke('settings:setOption', key, value),
    setExportDir: (kind, dir) => ipcRenderer.invoke('settings:setExportDir', kind, dir),
    pickExportDir: (kind) => ipcRenderer.invoke('settings:pickExportDir', kind),
    setWorkspace: (dir) => ipcRenderer.invoke('settings:setWorkspace', dir),
    pickWorkspace: () => ipcRenderer.invoke('settings:pickWorkspace'),
    setOnboarding: (flag, value) => ipcRenderer.invoke('settings:setOnboarding', flag, value),
  },
  // The Fish Audio key goes in and is never read back: the page sees only {set, fromEnv, last4}.
  secrets: {
    fishStatus: () => ipcRenderer.invoke('secrets:fishStatus'),
    setFishKey: (key) => ipcRenderer.invoke('secrets:setFishKey', key),
    testFishKey: () => ipcRenderer.invoke('secrets:testFishKey'),
  },
  preflight: {
    install: () => ipcRenderer.invoke('preflight:install'),
    recheck: () => ipcRenderer.invoke('preflight:recheck'),
    login: (method) => ipcRenderer.invoke('preflight:login', method),
    loginInput: (text) => ipcRenderer.invoke('preflight:loginInput', text),
    loginCancel: () => ipcRenderer.invoke('preflight:loginCancel'),
    updateClaude: () => ipcRenderer.invoke('preflight:updateClaude'),
    skipClaude: (skip) => ipcRenderer.invoke('preflight:skipClaude', skip),
    openLink: (url) => ipcRenderer.invoke('preflight:openLink', url),
  },
  soundEngines: {
    status: () => ipcRenderer.invoke('soundEngines:status'),
    install: (id) => ipcRenderer.invoke('soundEngines:install', id),
  },
  noticeAction: (id) => ipcRenderer.invoke('notice:action', id),
  style: {
    status: () => ipcRenderer.invoke('style:status'),
    readFile: (kind) => ipcRenderer.invoke('style:readFile', kind),
    saveFile: (kind, text, opened) => ipcRenderer.invoke('style:saveFile', kind, text, opened),
    answers: () => ipcRenderer.invoke('style:answers'),
    setAnswer: (id, value) => ipcRenderer.invoke('style:setAnswer', id, value),
    estimate: () => ipcRenderer.invoke('style:estimate'),
    compile: () => ipcRenderer.invoke('style:compile'),
    stop: () => ipcRenderer.invoke('style:stop'),
    previews: (opts) => ipcRenderer.invoke('style:previews', opts),
    discard: () => ipcRenderer.invoke('style:discard'),
    confirm: () => ipcRenderer.invoke('style:confirm'),
    createProfile: (name) => ipcRenderer.invoke('style:createProfile', name),
    switchProfile: (id) => ipcRenderer.invoke('style:switchProfile', id),
    deleteProfile: (id) => ipcRenderer.invoke('style:deleteProfile', id),
    fonts: () => ipcRenderer.invoke('style:fonts'),
    kernelStart: () => ipcRenderer.invoke('style:kernelStart'),
    kernelStop: () => ipcRenderer.invoke('style:kernelStop'),
    kernelResume: () => ipcRenderer.invoke('style:kernelResume'),
  },
  // A section of Home to show, and optionally the id of an element in it to scroll to.
  onHomeSection: (callback) => {
    const listener = (_event, section, anchor) => callback(section, anchor);
    ipcRenderer.on('home:section', listener);
    return () => ipcRenderer.removeListener('home:section', listener);
  },
  showFolder: (which) => ipcRenderer.invoke('folder:show', which),
  restart: () => ipcRenderer.invoke('app:restart'),
  projects: {
    list: () => ipcRenderer.invoke('projects:list'),
    open: (app, id) => ipcRenderer.invoke('projects:open', app, id),
  },
});
