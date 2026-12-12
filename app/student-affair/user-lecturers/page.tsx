'use client';

import PageLayout from '@/components/shared/PageLayout';
import UserManagementSection from '@/components/shared/UserManagementSection';

export default function StudentAffairUserLecturersPage() {
  return (
    <PageLayout role="student-affair">
      <UserManagementSection target="lecturers" />
    </PageLayout>
  );
}
