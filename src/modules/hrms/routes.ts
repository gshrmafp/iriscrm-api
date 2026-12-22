import { Router } from 'express';
import { employeeRouter } from './employees/routes';
import { designationRouter } from './organization/designations';
import { orgChartRouter } from './organization/org-chart';
import { hrDepartmentRouter } from './organization/departments';
import { onboardingRouter } from './onboarding/routes';
import { attendanceRouter } from './attendance/routes';
import { geofenceRouter } from './attendance/geofences';
import { shiftRouter } from './attendance/shifts';
import { regularizationRouter } from './attendance/regularizations';
import { leaveRouter } from './leave/routes';
import { peopleRouter } from './people/routes';

// Every HRMS route lives under /api/v1/hrms/*.
export const hrmsRouter = Router();
hrmsRouter.use(employeeRouter);
hrmsRouter.use(designationRouter);
hrmsRouter.use(orgChartRouter);
hrmsRouter.use(hrDepartmentRouter);
hrmsRouter.use(onboardingRouter);
hrmsRouter.use(attendanceRouter);
hrmsRouter.use(geofenceRouter);
hrmsRouter.use(shiftRouter);
hrmsRouter.use(regularizationRouter);
hrmsRouter.use(leaveRouter);
hrmsRouter.use(peopleRouter);
