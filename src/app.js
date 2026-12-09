// Entry point for Vercel (and any serverless host): default-exports the Express app.
// The database is connected on the first API request of each instance.
import express from 'express';
import { createApp } from './http.js';
import { ready } from './bootstrap.js';

const app = express();
app.use(
  createApp({
    beforeApi: async (req, res, next) => {
      await ready();
      next();
    },
  }),
);

export default app;
