// Fetches the URL given and prints the body, or the error: which server answered tells whether the
// runtime sent the request through the proxy of its environment.
fetch(process.argv[2] as string)
  .then((response) => response.text())
  .then(
    (text) => console.log(text),
    (error: Error) => console.log(`error: ${error.message}`),
  );
