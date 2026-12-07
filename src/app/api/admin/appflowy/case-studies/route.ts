import { getCaseStudies } from "@/lib/appflowy-case-studies";
import { createAppFlowyAdminHandlers } from "@/lib/appflowy-admin-cms-handlers";
import { CASE_STUDY_WRITE_SPEC, cmsSpecWrites } from "@/lib/appflowy-cms-write";

export const { GET, POST, PATCH, DELETE } = createAppFlowyAdminHandlers({
  surface: "Case Studies",
  listKey: "caseStudies",
  list: getCaseStudies,
  createRequired: {
    field: "title",
    message: "title is required",
    read: (body) => body.title,
  },
  writes: cmsSpecWrites(CASE_STUDY_WRITE_SPEC),
});
