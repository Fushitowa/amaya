import { Router } from "express";
import { requireAuth } from "../middleware/auth.js";
import { changeSnapshot } from "../utils/changeFeed.js";

const router = Router();

// O(1): the auth check plus two numbers. Portal tabs poll this and refetch their lists only when
// the version (or bootId, after an API restart) changes. See utils/changeFeed.js.
router.get("/", requireAuth, (_request, response) => {
  response.set("Cache-Control", "no-store");
  response.json(changeSnapshot());
});

export default router;
