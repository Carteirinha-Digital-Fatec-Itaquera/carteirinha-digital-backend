declare module 'pdf-parse' {
  function parse(data: Uint8Array): Promise<{ text: string }>;
  export = parse;
}
