'use client';

import PageLayout from '@/components/shared/PageLayout';
import { DepartmentLecturersSection } from '@/components/lecturer/DepartmentLecturers';

export default function AdminLecturersPage() {
  return (
    <PageLayout role="admin">
      <DepartmentLecturersSection mode="admin" />
    </PageLayout>
  );
}
