const { app, initialize } = require("../app");

const ready = initialize();

module.exports = async (req, res) => {
  await ready;
  return app(req, res);
};
