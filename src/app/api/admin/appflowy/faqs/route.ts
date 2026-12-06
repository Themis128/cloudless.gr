import { getAllFaqsAdmin } from "@/lib/appflowy-faqs";
import { createAppFlowyAdminHandlers } from "@/lib/appflowy-admin-cms-handlers";
import { FAQ_WRITE_SPEC } from "@/lib/appflowy-cms-write";

export const { GET, POST, PATCH, DELETE } = createAppFlowyAdminHandlers({
  surface: "FAQs",
  listKey: "faqs",
  list: getAllFaqsAdmin,
  createRequired: {
    field: "question",
    message: "question is required",
    read: (body) => body.question,
  },
  write: FAQ_WRITE_SPEC,
});
