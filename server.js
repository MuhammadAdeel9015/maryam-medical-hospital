
const { app, initialize } = require("./app");

const PORT = process.env.PORT || 5000;

initialize().then(() => {
  app.listen(PORT, () => {
    console.log("Maryam Medical Hospital API running");
    console.log(`http://localhost:${PORT}`);
  });
}).catch(() => {
  console.error("Server initialization failed");
  process.exit(1);
});
