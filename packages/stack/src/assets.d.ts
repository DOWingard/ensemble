// Font files are imported as URLs by both bundlers (webpack for renders, Vite for the preview).
declare module '*.woff2' {
  const url: string;
  export default url;
}
