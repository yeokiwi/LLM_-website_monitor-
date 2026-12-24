/**
 * Pass an async route's rejection to the error handler.
 *
 * Express 4 ignores the promise a handler returns, so a throw inside one is an
 * unhandled rejection — which ends the Node process, and with it the app.
 */
function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve()
      .then(() => fn(req, res, next))
      .catch(next);
  };
}

module.exports = { asyncHandler };
