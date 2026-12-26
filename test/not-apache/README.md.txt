# Example site

The source of the example site and the files that set up its web server.

## Getting started

Install the dependencies and start the development server:

    npm install
    npm run dev

Then open http://localhost:5173 in a browser.

## Layout

- `public/` holds the static files.
- `src/` holds the pages and the scripts.
- `conf/` holds the web server configuration.

## Deploying

Run `./deploy.sh` from the root of the project. The script builds the site,
copies it to the server and reloads the web server. Use a release name to
deploy an older build again.

Options are read from the `.env` file. Include only the values that differ
from the defaults.

## License

Released under the MIT License.
