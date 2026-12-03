import { AlertCircle, CheckCircle2 } from 'lucide-react';
import { Alert, AlertClose, AlertDescription } from '@/components/ui/alert';

export interface AdminFeedback {
  type: 'success' | 'error';
  text: string;
}

// 管理中心操作结果提示：放在操作发起处（板块顶部、抽屉底栏上方等），可手动关闭
export default function AdminFeedbackCallout({
  feedback,
  onClose,
}: {
  feedback: AdminFeedback;
  onClose: () => void;
}) {
  return (
    <Alert variant={feedback.type === 'success' ? 'success' : 'danger'}>
      {feedback.type === 'success' ? <CheckCircle2 /> : <AlertCircle />}
      <AlertDescription>{feedback.text}</AlertDescription>
      <AlertClose onClick={onClose} />
    </Alert>
  );
}
