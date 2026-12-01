const unsupported = () => {
  throw new Error('web-ext-run is stubbed in this repo; the browser-launch mode of vite-plugin-web-extension is not supported');
};

export default { cmd: { run: unsupported } };
