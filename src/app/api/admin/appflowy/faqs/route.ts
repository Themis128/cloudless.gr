import { getAllFaqsAdmin } from "@/lib/appflowy-faqs";
import { archiveFaq, createFaq, updateFaq } from "@/lib/appflowy-faq-writes";
import { createAppFlowyAdminHandlers } from "@/lib/appflowy-admin-cms-handlers";

export const { GET, POST, PATCH, DELETE } = createAppFlowyAdminHandlers({
  surface: "FAQs",
  listKey: "faqs",
  list: getAllFaqsAdmin,
  writes: { create: createFaq, update: updateFaq, archive: archiveFaq },
  createRequired: {
    field: "question",
    message: "question is required",
    read: (body) => body.question,
  },
});
