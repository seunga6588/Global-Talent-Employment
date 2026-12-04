// =========================================================
// admin/dashboard.html 전용 스크립트
// 전체 통계를 계산하고 Chart.js 로 그래프를 그립니다.
// =========================================================

(async function init() {
  const auth = await requireAdmin();
  if (!auth) return;
    if (auth.admin.department) {
    alert("이 메뉴는 전체 관리자만 접근할 수 있습니다.");
    window.location.href = "students.html";
    return;
  }
renderLayout("dashboard", auth.admin.name, auth.admin.department);

  await loadDashboard();
})();

async function loadDashboard() {
  // 필요한 데이터를 한 번에 가져옵니다. (recentAttempts는 최근 10건만 필요하므로 그대로 직접 조회)
  const [{ data: students }, { data: programs }, { data: enrollments }, { data: recentAttempts }] = await Promise.all([
    fetchAllRows("students", "id, name, student_no, department, completion_type"),
    fetchAllRows("programs", "id, name, required_hours, equivalent_group"),
    fetchAllRows("enrollments", "student_id, program_id, completed_hours, status"),
    supabaseClient.from("exam_attempts").select("student_id, student_no, exam_title, score, submitted_at, students(name)").order("submitted_at", { ascending: false }).limit(10),
  ]);

  renderStatCards(students, programs, enrollments);
  renderCompletionRateChart(programs, enrollments);
  renderStudentHoursChart(students, enrollments);
  renderDepartmentCompletionTable(students, enrollments, programs);
  renderRecentAttempts(recentAttempts);
}

function renderStatCards(students, programs, enrollments, attempts) {
  const totalStudents = students.length;

  // 학생별 전체 이수 여부 계산 ("동일과목 그룹" 반영)
  const byStudent = {};
  enrollments.forEach((e) => {
    byStudent[e.student_id] = byStudent[e.student_id] || [];
    byStudent[e.student_id].push(e);
  });

  let completed = 0, inProgress = 0, notStarted = 0;
  let totalHoursSum = 0;
  students.forEach((s) => {
    const rows = byStudent[s.id] || [];
    const { totalCompleted, overallStatus } = computeGroupedCompletion(programs, rows);
    totalHoursSum += totalCompleted;
    if (overallStatus === "이수") completed++;
    else if (overallStatus === "진행중") inProgress++;
    else notStarted++;
  });

  const avgHours = totalStudents ? (totalHoursSum / totalStudents).toFixed(1) : "0.0";

  document.getElementById("statTotalStudents").textContent = totalStudents + "명";
  document.getElementById("statCompleted").textContent = completed + "명";
  document.getElementById("statInProgress").textContent = inProgress + "명";
  document.getElementById("statNotStarted").textContent = notStarted + "명";
  document.getElementById("statTotalHours").textContent = totalHoursSum + "시간";
  document.getElementById("statAvgHours").textContent = avgHours + "시간";

  // 학습평가 통계는 exam_attempts 전체를 다시 조회해 정확히 계산
  fetchAllRows("exam_attempts", "score").then(({ data: allAttempts }) => {
    const count = allAttempts ? allAttempts.length : 0;
    const avg = count ? (allAttempts.reduce((s, a) => s + Number(a.score), 0) / count).toFixed(1) : "0.0";
    document.getElementById("statExamTakers").textContent = count + "명";
    document.getElementById("statExamAvg").textContent = avg + "점";
  });
}

function renderCompletionRateChart(programs, enrollments) {
  const labels = programs.map((p) => p.name);
  const rates = programs.map((p) => {
    const rows = enrollments.filter((e) => e.program_id === p.id);
    if (rows.length === 0) return 0;
    const done = rows.filter((r) => r.status === "이수" || r.status === "패스").length;
    return Math.round((done / rows.length) * 1000) / 10;
  });

  new Chart(document.getElementById("chartCompletionRate"), {
    type: "bar",
    data: { labels, datasets: [{ label: "이수율(%)", data: rates, backgroundColor: "#11306E" }] },
    options: { responsive: true, plugins: { legend: { display: false } }, scales: { y: { beginAtZero: true, max: 100 } } },
  });
}

function renderStudentHoursChart(students, enrollments) {
  const byStudent = {};
  enrollments.forEach((e) => {
    byStudent[e.student_id] = (byStudent[e.student_id] || 0) + Number(e.completed_hours || 0);
  });
  const idToStudent = {};
  students.forEach((s) => (idToStudent[s.id] = s));

  const ranked = Object.entries(byStudent)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10);

  new Chart(document.getElementById("chartStudentHours"), {
    type: "bar",
    data: {
      labels: ranked.map(([id]) => {
        const s = idToStudent[id];
        return s ? `${s.student_no} ${s.name} (${s.department ?? "학과미입력"})` : id;
      }),
      datasets: [{ label: "이수시간", data: ranked.map(([, h]) => h), backgroundColor: "#11306E" }],
    },
    options: { indexAxis: "y", responsive: true, plugins: { legend: { display: false } } },
  });
}

// 학과별 수료 현황: 대상자 수와 정규수료 / 단일수료 / 미수료 / 조기취업 인원
// 수료구분은 학생관리 화면과 같은 기준으로 계산합니다.
//  - 조기취업: 관리자가 직접 지정한 값은 그대로 유지
//  - 그 외: 총 이수시간 120시간 이상 = 정규수료, 120시간 미만이고 이수한 과목이 있으면 단일수료, 없으면 미수료
function renderDepartmentCompletionTable(students, enrollments, programs) {
  const byStudent = {};
  enrollments.forEach((e) => {
    byStudent[e.student_id] = byStudent[e.student_id] || [];
    byStudent[e.student_id].push(e);
  });

  const stats = {}; // { 학과: { total, 정규수료, 단일수료, 미수료, 조기취업 } }
  students.forEach((s) => {
    const dept = s.department || "(학과 없음)";
    stats[dept] = stats[dept] || { total: 0, "정규수료": 0, "단일수료": 0, "미수료": 0, "조기취업": 0 };

    let type = s.completion_type;
    if (type !== "조기취업") {
      const { totalCompleted, anyGroupCompleted } = computeGroupedCompletion(programs, byStudent[s.id] || []);
      type = determineAutoCompletionType(totalCompleted, anyGroupCompleted);
    }
    stats[dept].total += 1;
    stats[dept][type] += 1;
  });

  const depts = Object.keys(stats).sort((a, b) => a.localeCompare(b, "ko"));
  const tbody = document.getElementById("deptCompletionBody");
  if (!depts.length) {
    tbody.innerHTML = `<tr><td colspan="7" class="text-center text-muted py-3">등록된 학생이 없습니다.</td></tr>`;
    return;
  }

  const total = { total: 0, "정규수료": 0, "단일수료": 0, "미수료": 0, "조기취업": 0 };
  const pct = (n, d) => (d ? Math.round((n / d) * 1000) / 10 + "%" : "-");
  const rowHtml = (name, d, bold) => `<tr${bold ? ' style="font-weight:800; background:var(--light-gray);"' : ""}>
      <td>${name}</td>
      <td class="text-end">${d.total}명</td>
      <td class="text-end">${d["정규수료"]}명</td>
      <td class="text-end">${d["단일수료"]}명</td>
      <td class="text-end">${d["미수료"]}명</td>
      <td class="text-end">${d["조기취업"]}명</td>
      <td class="text-end">${pct(d["정규수료"], d.total)}</td>
    </tr>`;

  const rows = depts.map((dept) => {
    Object.keys(total).forEach((k) => (total[k] += stats[dept][k]));
    return rowHtml(dept, stats[dept], false);
  });
  tbody.innerHTML = rows.join("") + rowHtml("합계", total, true);
}

function renderRecentAttempts(attempts) {
  const tbody = document.getElementById("recentAttemptsBody");
  if (!attempts || attempts.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" class="text-center text-muted py-3">아직 제출된 시험이 없습니다.</td></tr>`;
    return;
  }
  tbody.innerHTML = attempts
    .map(
      (a) => `<tr>
        <td>${a.student_no}</td>
        <td><a class="row-link" href="student-detail.html?student_no=${encodeURIComponent(a.student_no)}">${a.students?.name ?? ""}</a></td>
        <td>${a.exam_title ?? ""}</td>
        <td>${a.score}점</td>
        <td>${new Date(a.submitted_at).toLocaleString("ko-KR")}</td>
      </tr>`
    )
    .join("");
}
