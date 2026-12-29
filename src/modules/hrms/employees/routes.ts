import { Router } from 'express';
import { limits } from '../../../core/rateLimit/rateLimit';
import multer from 'multer';
import { asyncHandler } from '../../../core/http/asyncHandler';
import { requireAuth } from '../../../core/middleware/requireAuth';
import { requirePermission } from '../../../core/middleware/requirePermission';
import { validateBody, validateQuery } from '../../../core/middleware/validate';
import { PERMISSIONS } from '../../../config/permissions';
import { employeeController } from './controller';
import { listEmployeesQuerySchema, setAssignmentsSchema, setGroupsSchema, updateEmployeeSchema, updateMyProfileSchema, upsertStatutorySchema } from './dto';
import { MAX_PHOTO_BYTES } from './service';

export const employeeRouter = Router();

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
const photoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_PHOTO_BYTES, files: 1 } });
const view = [requireAuth, requirePermission(PERMISSIONS.HR_EMPLOYEE_VIEW)];
const manage = [requireAuth, requirePermission(PERMISSIONS.HR_EMPLOYEE_MANAGE)];

/**
 * @openapi
 * /hrms/employees:
 *   get:
 *     summary: Employee directory. Results are scoped — Super Admin sees all, HR/Regional Admin their region, everyone else themselves and their reporting tree.
 *     tags: [HRMS Employees]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: search, schema: { type: string } }
 *       - { in: query, name: departmentId, schema: { type: string } }
 *       - { in: query, name: designationId, schema: { type: string } }
 *       - { in: query, name: regionId, schema: { type: string } }
 *       - { in: query, name: lifecycleStatus, schema: { type: string, enum: [ONBOARDING, PROBATION, CONFIRMED, NOTICE, EXITED] } }
 *       - { in: query, name: employmentType, schema: { type: string, enum: [FULL_TIME, PART_TIME, CONTRACT, INTERN, CONSULTANT] } }
 *       - { in: query, name: includeExited, schema: { type: boolean } }
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: pageSize, schema: { type: integer } }
 *       - { in: query, name: sortBy, schema: { type: string, enum: [name, joiningDate, createdAt] } }
 *       - { in: query, name: sortOrder, schema: { type: string, enum: [asc, desc] } }
 *     responses:
 *       200: { description: OK }
 */
employeeRouter.get('/hrms/employees', ...view, validateQuery(listEmployeesQuerySchema), asyncHandler(employeeController.list));

/**
 * @openapi
 * /hrms/employees/me:
 *   get:
 *     summary: The caller's own employee record
 *     tags: [HRMS Employees]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: OK }
 *   patch:
 *     summary: Update the caller's own contact details (phone, personal email, addresses, emergency contact)
 *     tags: [HRMS Employees]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               phone: { type: string, nullable: true }
 *               personalEmail: { type: string, nullable: true }
 *               currentAddress: { type: string, nullable: true }
 *               permanentAddress: { type: string, nullable: true }
 *               currentCity: { type: string, nullable: true }
 *               currentState: { type: string, nullable: true, description: One of the Indian states / UTs }
 *               currentPincode: { type: string, nullable: true }
 *               permanentCity: { type: string, nullable: true }
 *               permanentState: { type: string, nullable: true }
 *               permanentPincode: { type: string, nullable: true }
 *               emergencyContactName: { type: string, nullable: true }
 *               emergencyContactPhone: { type: string, nullable: true }
 *               emergencyContactRel: { type: string, nullable: true }
 *     responses:
 *       200: { description: OK }
 */
employeeRouter.get('/hrms/employees/me', ...view, asyncHandler(employeeController.getMe));
employeeRouter.patch('/hrms/employees/me', ...view, validateBody(updateMyProfileSchema), asyncHandler(employeeController.updateMe));

/**
 * @openapi
 * /hrms/employees/{id}:
 *   get:
 *     summary: One employee (by employee id or employee code such as EMP042), within the caller's scope
 *     tags: [HRMS Employees]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: OK }
 *       404: { description: Not found or outside the caller's scope }
 *   patch:
 *     summary: HR edit of personal and employment details. Department, designation, status and manager changes are recorded in the employment history; EXITED deactivates the login.
 *     tags: [HRMS Employees]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               phone: { type: string, nullable: true }
 *               personalEmail: { type: string, nullable: true }
 *               currentAddress: { type: string, nullable: true }
 *               permanentAddress: { type: string, nullable: true }
 *               emergencyContactName: { type: string, nullable: true }
 *               emergencyContactPhone: { type: string, nullable: true }
 *               emergencyContactRel: { type: string, nullable: true }
 *               dateOfBirth: { type: string, format: date, nullable: true }
 *               gender: { type: string, enum: [MALE, FEMALE, OTHER, UNDISCLOSED], nullable: true }
 *               designationId: { type: string, nullable: true }
 *               departmentId: { type: string, nullable: true }
 *               reportingToId: { type: string, nullable: true }
 *               employmentType: { type: string, enum: [FULL_TIME, PART_TIME, CONTRACT, INTERN, CONSULTANT] }
 *               lifecycleStatus: { type: string, enum: [ONBOARDING, PROBATION, CONFIRMED, NOTICE, EXITED] }
 *               joiningDate: { type: string, format: date, nullable: true }
 *               probationStartsOn: { type: string, format: date, nullable: true }
 *               probationEndsOn: { type: string, format: date, nullable: true }
 *               confirmedOn: { type: string, format: date, nullable: true }
 *               noticePeriodDays: { type: integer, nullable: true }
 *               exitDate: { type: string, format: date, nullable: true }
 *               workLocation: { type: string, nullable: true }
 *               firstName: { type: string }
 *               lastName: { type: string, nullable: true }
 *               maritalStatus: { type: string, enum: [SINGLE, MARRIED, DIVORCED, WIDOWED, UNDISCLOSED], nullable: true }
 *               alternateManagerId: { type: string, nullable: true }
 *               coordinatorId: { type: string, nullable: true }
 *               accountsManagerId: { type: string, nullable: true }
 *               weeklyOffsOverride: { type: array, items: { type: integer, minimum: 0, maximum: 6 }, description: "0 = Sunday; empty = the shift's weekly offs" }
 *               currentCity: { type: string, nullable: true }
 *               currentState: { type: string, nullable: true, description: One of the Indian states / UTs }
 *               currentPincode: { type: string, nullable: true }
 *               permanentCity: { type: string, nullable: true }
 *               permanentState: { type: string, nullable: true }
 *               permanentPincode: { type: string, nullable: true }
 *               effectiveDate: { type: string, format: date }
 *               note: { type: string }
 *     responses:
 *       200: { description: OK }
 */
employeeRouter.get('/hrms/employees/:id', ...view, asyncHandler(employeeController.get));
employeeRouter.patch('/hrms/employees/:id', ...manage, validateBody(updateEmployeeSchema), asyncHandler(employeeController.update));

/**
 * @openapi
 * /hrms/employees/{id}/statutory:
 *   get:
 *     summary: Bank and statutory details. Masked for the employee themselves and for HR without hr.employee.sensitive.view.
 *     tags: [HRMS Employees]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: OK }
 *   put:
 *     summary: Set bank and statutory details (stored encrypted). null clears a field, omitted leaves it unchanged.
 *     tags: [HRMS Employees]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               bankId: { type: string, nullable: true, description: From Masters → Banks }
 *               bankName: { type: string, nullable: true, description: Legacy free text; set automatically from bankId }
 *               accountHolderName: { type: string, nullable: true }
 *               bankAccount: { type: string, nullable: true }
 *               ifsc: { type: string, nullable: true }
 *               pan: { type: string, nullable: true }
 *               aadhaar: { type: string, nullable: true }
 *               uan: { type: string, nullable: true }
 *               pfNumber: { type: string, nullable: true }
 *               esiNumber: { type: string, nullable: true }
 *     responses:
 *       200: { description: OK }
 */
employeeRouter.get('/hrms/employees/:id/statutory', ...view, asyncHandler(employeeController.getStatutory));
employeeRouter.put('/hrms/employees/:id/statutory', ...manage, validateBody(upsertStatutorySchema), asyncHandler(employeeController.upsertStatutory));

/**
 * @openapi
 * /hrms/employees/{id}/history:
 *   get:
 *     summary: Employment history (status, department, designation and manager changes), newest first
 *     tags: [HRMS Employees]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: OK }
 */
employeeRouter.get('/hrms/employees/:id/history', ...view, asyncHandler(employeeController.history));

/**
 * @openapi
 * /hrms/employees/{id}/documents:
 *   get:
 *     summary: An employee's HR documents (the employee themselves or HR)
 *     tags: [HRMS Employees]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: OK }
 *   post:
 *     summary: Upload an HR document (PDF, image or Word, max 10 MB)
 *     tags: [HRMS Employees]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required: [file, category, title]
 *             properties:
 *               file: { type: string, format: binary }
 *               category: { type: string, enum: [AADHAAR, PAN, BANK_PROOF, RESUME, OFFER_LETTER, APPOINTMENT_LETTER, ID_PROOF, ADDRESS_PROOF, EDUCATION, EXPERIENCE, POLICY, OTHER] }
 *               title: { type: string }
 *     responses:
 *       201: { description: Created }
 */
employeeRouter.get('/hrms/employees/:id/documents', ...view, asyncHandler(employeeController.listDocuments));
employeeRouter.post('/hrms/employees/:id/documents', ...view, limits.heavy, upload.single('file'), asyncHandler(employeeController.uploadDocument));

/**
 * @openapi
 * /hrms/employees/{id}/documents/{documentId}:
 *   get:
 *     summary: Download an HR document
 *     tags: [HRMS Employees]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: documentId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: File }
 *   delete:
 *     summary: Remove an HR document (HR only; kept for audit)
 *     tags: [HRMS Employees]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: documentId, required: true, schema: { type: string } }
 *     responses:
 *       204: { description: Deleted }
 */
employeeRouter.get('/hrms/employees/:id/documents/:documentId', ...view, asyncHandler(employeeController.downloadDocument));
employeeRouter.delete('/hrms/employees/:id/documents/:documentId', ...manage, asyncHandler(employeeController.deleteDocument));

/**
 * @openapi
 * /hrms/employees/{id}/documents/{documentId}/verify:
 *   post:
 *     summary: Mark an HR document as verified (HR only)
 *     tags: [HRMS Employees]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: documentId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: OK }
 */
employeeRouter.post('/hrms/employees/:id/documents/:documentId/verify', ...manage, asyncHandler(employeeController.verifyDocument));

/**
 * @openapi
 * /hrms/employees/{id}/documents/{documentId}/link:
 *   post:
 *     summary: A short-lived link (≈5 min) that opens the document without a login header — for mobile and new browser tabs. Returns a path relative to /api/v1.
 *     tags: [HRMS Employees]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: documentId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "{ path, expiresAt }" }
 */
employeeRouter.post('/hrms/employees/:id/documents/:documentId/link', ...view, asyncHandler(employeeController.documentLink));

/**
 * @openapi
 * /hrms/employees/{id}/photo:
 *   get:
 *     summary: Profile photo (anyone who can see the employee)
 *     tags: [HRMS Employees]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Image }
 *       404: { description: No photo }
 *   put:
 *     summary: Set the profile photo (the employee themselves or HR). JPG, PNG or WEBP, max 2 MB.
 *     tags: [HRMS Employees]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required: [photo]
 *             properties:
 *               photo: { type: string, format: binary }
 *     responses:
 *       200: { description: The updated employee }
 *   delete:
 *     summary: Remove the profile photo (the employee themselves or HR)
 *     tags: [HRMS Employees]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       204: { description: Removed }
 */
employeeRouter.get('/hrms/employees/:id/photo', ...view, asyncHandler(employeeController.getPhoto));
employeeRouter.put('/hrms/employees/:id/photo', ...view, limits.heavy, photoUpload.single('photo'), asyncHandler(employeeController.setPhoto));
employeeRouter.delete('/hrms/employees/:id/photo', ...view, asyncHandler(employeeController.deletePhoto));

/**
 * @openapi
 * /hrms/employees/{id}/groups:
 *   put:
 *     summary: Set which employee groups the person belongs to (HR). Replaces the current list.
 *     tags: [HRMS Employees]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [groupIds]
 *             properties:
 *               groupIds: { type: array, items: { type: string } }
 *     responses:
 *       200: { description: The updated employee }
 */
employeeRouter.put('/hrms/employees/:id/groups', ...manage, validateBody(setGroupsSchema), asyncHandler(employeeController.setGroups));

/**
 * @openapi
 * /hrms/employees/{id}/assignments:
 *   get:
 *     summary: Projects and AMC contracts the person is assigned to
 *     tags: [HRMS Employees]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "{ projects, amcContracts }" }
 *   put:
 *     summary: Set the person's project and AMC assignments (HR, within their branch). Replaces the current lists.
 *     tags: [HRMS Employees]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [projectIds, amcContractIds]
 *             properties:
 *               projectIds: { type: array, items: { type: string } }
 *               amcContractIds: { type: array, items: { type: string } }
 *     responses:
 *       200: { description: "{ projects, amcContracts }" }
 */
employeeRouter.get('/hrms/employees/:id/assignments', ...view, asyncHandler(employeeController.listAssignments));
employeeRouter.put('/hrms/employees/:id/assignments', ...manage, validateBody(setAssignmentsSchema), asyncHandler(employeeController.setAssignments));

/**
 * @openapi
 * /hrms/assignable-work:
 *   get:
 *     summary: Projects and AMC contracts HR can assign people to (own branch; all for Super Admin). Up to 100 of each.
 *     tags: [HRMS Employees]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: search, schema: { type: string } }
 *     responses:
 *       200: { description: "{ projects, amcContracts }" }
 */
employeeRouter.get('/hrms/assignable-work', ...manage, asyncHandler(employeeController.assignableWork));
