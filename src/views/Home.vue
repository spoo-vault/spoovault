<template>
  <div class="container">
    <div class="row justify-content-center">
      <div class="col-md-8">
        <div class="card">
          <div class="card-header">
            <h3 class="card-title">Home</h3>
          </div>
          <div class="card-body">
            <div class="tab-content" id="tab-content-1">
              <div class="tab-pane fade active show" id="dashboard" role="tabpanel" aria-labelledby="dashboard-tab">
                <router-link to="/dashboard" class="nav-link active">
                  <i class="fa fa-home"></i>
                  Dashboard
                </router-link>
              </div>
              <div class="tab-pane fade" id="vaults" role="tabpanel" aria-labelledby="vaults-tab">
                <router-link to="/vaults" class="nav-link">
                  <i class="fa fa-lock"></i>
                  Vaults
                </router-link>
              </div>
              <div class="tab-pane fade" id="documents" role="tabpanel" aria-labelledby="documents-tab">
                <router-link to="/documents" class="nav-link">
                  <i class="fa fa-file-text"></i>
                  Documents
                </router-link>
              </div>
              <div class="tab-pane fade" id="profile" role="tabpanel" aria-labelledby="profile-tab">
                <router-link to="/profile" class="nav-link">
                  <i class="fa fa-user"></i>
                  Profile
                </router-link>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script>
export default {
  mounted() {
    const tabs = document.querySelectorAll('.nav-link');
    const activeTab = document.querySelector('.nav-link.active');
    const tabContent = document.querySelectorAll('.tab-pane');

    tabs.forEach(tab => {
      tab.addEventListener('click', () => {
        tab.classList.remove('active');
        activeTab.classList.add('active');
        tabContent.forEach(content => {
          content.classList.remove('show');
          content.classList.remove('fade');
        });
        const targetContent = document.querySelector(`#${tab.getAttribute('aria-labelledby')}`);
        targetContent.classList.add('show');
        targetContent.classList.add('fade');
      });
    });
  }
};
</script>
